import { createHash } from 'node:crypto';
import type { BrowserContext, Locator, Page, Request } from 'playwright';
import { visibleDeadline } from '../../core/domain/deadline';
import type { CapturedAssignment } from '../../core/domain/model';
import type { AuthorizedAttachment, DeliveryPageEditor, DeliveryPageObservation, DeliveryTarget } from '../sender/aula-virtual-delivery-browser';
import { authorizedPdf } from './profiles';
import { normalizeIdentity, parseMoodleDeadline, validatePortalLink } from './security';

export class SessionExpired extends Error {}
export class IdentityMismatch extends Error {}

const EMAIL_PATTERN = /[^\s@<>()"',;]+@[^\s@<>()"',;]+\.[^\s@<>()"',;]+/g;
const PORTAL_FETCH_TIMEOUT_MS = 20_000;

interface PortalFetchEnvelope<T> {
  kind: 'ok' | 'session_expired' | 'http_error';
  status?: number;
  finalUrl: string;
  data?: T;
}

async function runPortalFetchWithRetry<T>(
  url: string,
  portal: string,
  run: (safeUrl: string, timeoutMs: number) => Promise<PortalFetchEnvelope<T>>,
  timeoutMs = PORTAL_FETCH_TIMEOUT_MS,
): Promise<{ finalUrl: string; data: T }> {
  const safeUrl = validatePortalLink(url, portal, true);
  if (!safeUrl) throw new SessionExpired();

  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const result = await run(safeUrl, timeoutMs);
      if (result.kind === 'session_expired') throw new SessionExpired();
      if (!validatePortalLink(result.finalUrl, portal, false)) throw new SessionExpired();
      const pathname = new URL(result.finalUrl).pathname;
      if (/\/(?:login|auth\/oauth2)\//.test(pathname)) throw new SessionExpired();
      if (result.kind === 'http_error') {
        if (result.status === 401 || result.status === 403) throw new SessionExpired();
        throw new Error(`Portal HTTP ${result.status ?? 0} for ${safeUrl}`);
      }
      if (result.data === undefined) throw new Error(`Missing portal payload for ${safeUrl}`);
      return { finalUrl: result.finalUrl, data: result.data };
    } catch (error) {
      if (error instanceof SessionExpired || error instanceof IdentityMismatch) throw error;
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Portal fetch failed');
}

function normalizeObservedEmails(candidates: string[]): string[] {
  const observed = new Set<string>();
  const tryAdd = (raw: string) => {
    const trimmed = raw.trim().replace(/^mailto:/i, '').split('?')[0]?.trim() ?? '';
    if (!trimmed) return;
    try {
      observed.add(normalizeIdentity(trimmed));
      return;
    } catch {
      // Fall through to extract embedded email addresses from descriptive text.
    }
    for (const match of trimmed.matchAll(EMAIL_PATTERN)) {
      const token = match[0].replace(/[.,;:!?)]+$/, '');
      try {
        observed.add(normalizeIdentity(token));
      } catch {
        // Ignore non-email tokens.
      }
    }
  };
  for (const candidate of candidates) {
    tryAdd(candidate);
  }
  return [...observed];
}

export async function requirePortalPage(page: Page, portal: string) {
  if (!validatePortalLink(page.url(), portal, false)) throw new SessionExpired();
  const pathname = new URL(page.url()).pathname;
  if (/\/(?:login|auth\/oauth2)\//.test(pathname)) throw new SessionExpired();
  if (await page.locator('body.notloggedin, form#login, input[name="username"]').count()) throw new SessionExpired();
  const hasLoginPrompt = await page.locator('.logininfo a[href*="/login/"], .usermenu .login a[href*="/login/"]').count();
  if (hasLoginPrompt && !(await page.locator('body.loggedin, .usermenu a[href*="/user/profile.php"]').count())) {
    throw new SessionExpired();
  }
}

async function extractProfileEmailGroups(profile: Page): Promise<{ profileEmails: string[]; regionEmails: string[] }> {
  await profile.locator('.userprofile, #region-main, main, dl dt, a[href^="mailto:" i]')
    .first()
    .waitFor({ state: 'attached', timeout: 4000 })
    .catch(() => undefined);

  const labelCandidates = await profile.locator('.userprofile dl dt, dl dt').evaluateAll((labels) => {
    const found: string[] = [];
    const labelPattern = /^(direcci[oó]n de correo|correo electr[oó]nico|email address|correo)$/i;
    for (const node of labels) {
      if (!labelPattern.test(node.textContent?.trim() ?? '')) continue;
      const dd = node.nextElementSibling;
      if (!dd) continue;
      for (const anchor of dd.querySelectorAll('a[href^="mailto:" i]')) {
        const href = anchor.getAttribute('href')?.trim() ?? '';
        if (/^mailto:/i.test(href)) {
          const raw = href.slice(7).split('?')[0] ?? '';
          if (raw) {
            found.push(raw);
            try { found.push(decodeURIComponent(raw)); } catch { /* ignore malformed URI */ }
          }
        }
        const text = anchor.textContent?.trim() ?? '';
        if (text) found.push(text);
      }
      const ddText = dd.textContent?.trim() ?? '';
      if (ddText) found.push(ddText);
    }
    return found;
  });

  const profileMailtoCandidates = await profile.locator('.userprofile a[href^="mailto:" i]').evaluateAll((anchors) => {
    const found: string[] = [];
    for (const anchor of anchors) {
      const href = anchor.getAttribute('href')?.trim() ?? '';
      if (/^mailto:/i.test(href)) {
        const raw = href.slice(7).split('?')[0] ?? '';
        if (raw) {
          found.push(raw);
          try { found.push(decodeURIComponent(raw)); } catch { /* ignore malformed URI */ }
        }
      }
      const text = anchor.textContent?.trim() ?? '';
      if (text) found.push(text);
    }
    return found;
  });

  const profileTextCandidates = await profile.locator('.userprofile').evaluateAll((sections) => {
    const found: string[] = [];
    const regex = /[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+/g;
    for (const section of sections) {
      for (const match of (section.textContent ?? '').matchAll(regex)) {
        found.push(match[0]);
      }
    }
    return found;
  });

  const regionMailtoCandidates = await profile.locator('#region-main a[href^="mailto:" i], main a[href^="mailto:" i]').evaluateAll((anchors) => {
    const found: string[] = [];
    for (const anchor of anchors) {
      const href = anchor.getAttribute('href')?.trim() ?? '';
      if (/^mailto:/i.test(href)) {
        const raw = href.slice(7).split('?')[0] ?? '';
        if (raw) {
          found.push(raw);
          try { found.push(decodeURIComponent(raw)); } catch { /* ignore malformed URI */ }
        }
      }
      const text = anchor.textContent?.trim() ?? '';
      if (text) found.push(text);
    }
    return found;
  });

  return {
    profileEmails: normalizeObservedEmails([...labelCandidates, ...profileMailtoCandidates, ...profileTextCandidates]),
    regionEmails: normalizeObservedEmails(regionMailtoCandidates),
  };
}

export async function extractObservedEmails(profile: Page): Promise<string[]> {
  const { profileEmails, regionEmails } = await extractProfileEmailGroups(profile);
  return [...new Set([...profileEmails, ...regionEmails])];
}

async function extractEditProfileEmails(profile: Page): Promise<string[]> {
  await profile.locator('input[name="email"], #id_email, #fitem_id_email, #region-main, main, form')
    .first()
    .waitFor({ state: 'attached', timeout: 2500 })
    .catch(() => undefined);

  const inputValues = await profile.locator('input[name="email"], #id_email').evaluateAll((nodes) =>
    nodes.map((node) => ('value' in node && typeof (node as { value?: unknown }).value === 'string'
      ? (node as { value: string }).value
      : node.getAttribute('value') ?? '')));

  const staticFieldValues = await profile.locator('#fitem_id_email .felement, #fitem_id_email').evaluateAll((nodes) => {
    const found: string[] = [];
    for (const node of nodes) {
      for (const anchor of node.querySelectorAll('a[href^="mailto:" i]')) {
        const href = anchor.getAttribute('href')?.trim() ?? '';
        if (/^mailto:/i.test(href)) {
          const raw = href.slice(7).split('?')[0] ?? '';
          if (raw) {
            found.push(raw);
            try { found.push(decodeURIComponent(raw)); } catch { /* ignore malformed URI */ }
          }
        }
        const text = anchor.textContent?.trim() ?? '';
        if (text) found.push(text);
      }
      const text = node.textContent?.trim() ?? '';
      if (text) found.push(text);
    }
    return found;
  });

  return normalizeObservedEmails([...inputValues, ...staticFieldValues]);
}

async function fetchProfileEmailsViaFetch(
  page: Page,
  portal: string,
  target: string,
): Promise<{ profileEmails: string[]; regionEmails: string[] } | null> {
  try {
    const { data } = await runPortalFetchWithRetry(target, portal, (safeUrl, timeoutMs) =>
      page.evaluate(async ({ url, requestTimeoutMs }) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
        try {
          const res = await fetch(url, { method: 'GET', credentials: 'include', mode: 'same-origin', redirect: 'follow', signal: controller.signal });
          const finalUrl = res.url || url;
          if (!res.ok) return { kind: 'http_error' as const, status: res.status, finalUrl };
          const doc = new DOMParser().parseFromString(await res.text(), 'text/html');
          if (doc.querySelector('body.notloggedin, form#login, input[name="username"]')) {
            return { kind: 'session_expired' as const, finalUrl };
          }
          const hasLoginPrompt = doc.querySelector('.logininfo a[href*="/login/"], .usermenu .login a[href*="/login/"]');
          if (hasLoginPrompt && !doc.querySelector('body.loggedin, .usermenu a[href*="/user/profile.php"]')) {
            return { kind: 'session_expired' as const, finalUrl };
          }
          const labelPattern = /^(direcci[oó]n de correo|correo electr[oó]nico|email address|correo)$/i;
          const collectMailto = (anchor: Element, out: string[]) => {
            const href = anchor.getAttribute('href')?.trim() ?? '';
            if (/^mailto:/i.test(href)) {
              const raw = href.slice(7).split('?')[0] ?? '';
              if (raw) {
                out.push(raw);
                try { out.push(decodeURIComponent(raw)); } catch { /* ignore */ }
              }
            }
            const text = anchor.textContent?.trim() ?? '';
            if (text) out.push(text);
          };
          const labelCandidates: string[] = [];
          for (const node of doc.querySelectorAll('.userprofile dl dt, dl dt')) {
            if (!labelPattern.test(node.textContent?.trim() ?? '')) continue;
            const dd = node.nextElementSibling;
            if (!dd) continue;
            for (const anchor of dd.querySelectorAll('a[href^="mailto:" i]')) collectMailto(anchor, labelCandidates);
            const ddText = dd.textContent?.trim() ?? '';
            if (ddText) labelCandidates.push(ddText);
          }
          const profileMailtoCandidates: string[] = [];
          for (const anchor of doc.querySelectorAll('.userprofile a[href^="mailto:" i]')) collectMailto(anchor, profileMailtoCandidates);
          const profileTextCandidates: string[] = [];
          const regex = /[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+/g;
          for (const section of doc.querySelectorAll('.userprofile')) {
            for (const match of (section.textContent ?? '').matchAll(regex)) profileTextCandidates.push(match[0]);
          }
          const regionMailtoCandidates: string[] = [];
          for (const anchor of doc.querySelectorAll('#region-main a[href^="mailto:" i], main a[href^="mailto:" i]')) {
            collectMailto(anchor, regionMailtoCandidates);
          }
          return {
            kind: 'ok' as const,
            finalUrl,
            data: {
              labelCandidates,
              profileMailtoCandidates,
              profileTextCandidates,
              regionMailtoCandidates,
            },
          };
        } finally {
          clearTimeout(timer);
        }
      }, { url: safeUrl, requestTimeoutMs: timeoutMs }),
    );
    return {
      profileEmails: normalizeObservedEmails([...data.labelCandidates, ...data.profileMailtoCandidates, ...data.profileTextCandidates]),
      regionEmails: normalizeObservedEmails(data.regionMailtoCandidates),
    };
  } catch (error) {
    if (error instanceof SessionExpired || error instanceof IdentityMismatch) throw error;
    return null;
  }
}

async function fetchEditEmailsViaFetch(page: Page, portal: string, editTarget: string): Promise<string[] | null> {
  try {
    const { data } = await runPortalFetchWithRetry(editTarget, portal, (safeUrl, timeoutMs) =>
      page.evaluate(async ({ url, requestTimeoutMs }) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
        try {
          const res = await fetch(url, { method: 'GET', credentials: 'include', mode: 'same-origin', redirect: 'follow', signal: controller.signal });
          const finalUrl = res.url || url;
          if (!res.ok) return { kind: 'http_error' as const, status: res.status, finalUrl };
          const doc = new DOMParser().parseFromString(await res.text(), 'text/html');
          if (doc.querySelector('body.notloggedin, form#login, input[name="username"]')) {
            return { kind: 'session_expired' as const, finalUrl };
          }
          const hasLoginPrompt = doc.querySelector('.logininfo a[href*="/login/"], .usermenu .login a[href*="/login/"]');
          if (hasLoginPrompt && !doc.querySelector('body.loggedin, .usermenu a[href*="/user/profile.php"]')) {
            return { kind: 'session_expired' as const, finalUrl };
          }
          const inputValues = Array.from(doc.querySelectorAll('input[name="email"], #id_email'))
            .map((node) => node.getAttribute('value') ?? '');
          const staticFieldValues: string[] = [];
          for (const node of doc.querySelectorAll('#fitem_id_email .felement, #fitem_id_email')) {
            for (const anchor of node.querySelectorAll('a[href^="mailto:" i]')) {
              const href = anchor.getAttribute('href')?.trim() ?? '';
              if (/^mailto:/i.test(href)) {
                const raw = href.slice(7).split('?')[0] ?? '';
                if (raw) {
                  staticFieldValues.push(raw);
                  try { staticFieldValues.push(decodeURIComponent(raw)); } catch { /* ignore */ }
                }
              }
              const text = anchor.textContent?.trim() ?? '';
              if (text) staticFieldValues.push(text);
            }
            const text = node.textContent?.trim() ?? '';
            if (text) staticFieldValues.push(text);
          }
          return { kind: 'ok' as const, finalUrl, data: [...inputValues, ...staticFieldValues] };
        } finally {
          clearTimeout(timer);
        }
      }, { url: safeUrl, requestTimeoutMs: timeoutMs }),
    );
    return normalizeObservedEmails(data);
  } catch (error) {
    if (error instanceof SessionExpired || error instanceof IdentityMismatch) throw error;
    return null;
  }
}

export async function verifyIdentity(page: Page, portal: string, expected: string): Promise<void> {
  const normalizedExpected = normalizeIdentity(expected);
  await requirePortalPage(page, portal);
  const profileLink = page.locator('.usermenu a[href*="/user/profile.php"]').first();
  const link = (await profileLink.count()) > 0
    ? await profileLink.getAttribute('href', { timeout: 1000 }).catch(() => null)
    : null;
  const target = validatePortalLink(link ?? new URL('user/profile.php', portal).href, portal, true);
  if (!target) throw new IdentityMismatch();

  // Fast path: SSR fetch() on the active session page (~0.4s, zero extra Chromium tab).
  const fetchedProfile = await fetchProfileEmailsViaFetch(page, portal, target);
  if (fetchedProfile) {
    const observed = [...new Set([...fetchedProfile.profileEmails, ...fetchedProfile.regionEmails])];
    if (observed.includes(normalizedExpected)) return;
    if (fetchedProfile.profileEmails.length > 0) throw new IdentityMismatch();

    for (const editPath of ['user/edit.php', 'user/editadvanced.php']) {
      const editTarget = validatePortalLink(new URL(editPath, portal).href, portal, true);
      if (!editTarget) continue;
      const editEmails = await fetchEditEmailsViaFetch(page, portal, editTarget);
      if (!editEmails) continue;
      if (editEmails.includes(normalizedExpected)) return;
      if (editEmails.length > 0) throw new IdentityMismatch();
    }
    if (observed.length > 0) throw new IdentityMismatch();
  }

  // Fallback: dedicated Playwright tab for transient or JS-rendered profile views.
  const profile = await page.context().newPage();
  profile.setDefaultTimeout(20_000);
  profile.setDefaultNavigationTimeout(20_000);
  try {
    await profile.goto(target, { waitUntil: 'domcontentloaded' });
    await requirePortalPage(profile, portal);

    const { profileEmails, regionEmails } = await extractProfileEmailGroups(profile);
    const observed = [...new Set([...profileEmails, ...regionEmails])];
    if (observed.includes(normalizedExpected)) return;
    if (profileEmails.length > 0) throw new IdentityMismatch();

    // When email is hidden on /user/profile.php, fall back to the user's own profile edit page.
    for (const editPath of ['user/edit.php', 'user/editadvanced.php']) {
      const editTarget = validatePortalLink(new URL(editPath, portal).href, portal, true);
      if (!editTarget) continue;
      await profile.goto(editTarget, { waitUntil: 'domcontentloaded' });
      await requirePortalPage(profile, portal);
      const editEmails = await extractEditProfileEmails(profile);
      if (editEmails.includes(normalizedExpected)) return;
      if (editEmails.length > 0) throw new IdentityMismatch();
    }

    if (observed.length > 0) throw new IdentityMismatch();
    throw new SessionExpired();
  } finally {
    await profile.close().catch(() => undefined);
  }
}

async function links(page: Page, selector: string, portal: string): Promise<string[]> {
  const hrefs = await page.locator(selector).evaluateAll((nodes) => nodes.map((node) => node.getAttribute('href') ?? ''));
  return [...new Set(hrefs.map((href) => validatePortalLink(href, portal, true)).filter((href): href is string => href !== null))];
}

function normalizeText(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function normalizeMatchKey(value: string): string {
  return normalizeText(value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function classifySubmissionStatus(visibleStatus: string): DeliveryPageObservation['state'] {
  const normalized = normalizeMatchKey(visibleStatus);
  if (!normalized) return 'unknown';
  if (/^(?:enviado para calificar|enviado para calificacion|entregado para calificar|entregado para calificacion|submitted for grading)\b/.test(normalized)) {
    return 'submitted';
  }
  if (/^(?:borrador|draft)\b/.test(normalized)) {
    return 'draft';
  }
  if (/^(?:todavia no se han realizado envios?|no se ha enviado nada|no enviado|no entregado|sin intento|sin entregas?|sin envios?|no submissions?|no attempt|nothing has been submitted|not submitted)\b/.test(normalized)) {
    return 'open';
  }
  if (/^(?:cerrad|closed\b|no se aceptan entregas\b|submissions are closed\b)/.test(normalized)) {
    return 'closed';
  }
  return 'unknown';
}

function courseIdKey(urlString: string): string | null {
  try {
    const parsed = new URL(urlString);
    if (!parsed.pathname.endsWith('/course/view.php')) return null;
    const id = parsed.searchParams.get('id')?.trim();
    return id && /^\d+$/.test(id) ? `id:${id}` : null;
  } catch {
    return null;
  }
}

function looksLikeShortname(value: string): boolean {
  const trimmed = normalizeText(value);
  if (!trimmed) return true;
  return !/\s/.test(trimmed) && /[_-]/.test(trimmed) && /\d/.test(trimmed);
}

async function extractCourseHeading(page: Page): Promise<string> {
  const candidates = [
    page.locator('.page-header-headings h1').first(),
    page.locator('#page-header h1').first(),
    page.locator('h1').last(),
  ];
  for (const locator of candidates) {
    if ((await locator.count()) > 0) {
      const text = normalizeText(await locator.innerText().catch(() => ''));
      if (text) return text;
    }
  }
  return '';
}

function recordCourseName(courseNames: Map<string, string>, keys: Array<string | null>, name: string): void {
  const cleaned = normalizeText(name);
  if (!cleaned) return;
  const cleanedIsShort = looksLikeShortname(cleaned);
  for (const key of keys) {
    if (!key) continue;
    const current = courseNames.get(key);
    if (!current) {
      courseNames.set(key, cleaned);
      continue;
    }
    const currentIsShort = looksLikeShortname(current);
    if (
      (currentIsShort && !cleanedIsShort)
      || (currentIsShort === cleanedIsShort && cleaned.length > current.length)
    ) {
      courseNames.set(key, cleaned);
    }
  }
}

interface BreadcrumbCourseCandidate {
  href: string;
  title: string;
  text: string;
}

function resolveCourseNameFromExtracted(
  breadcrumbLinks: BreadcrumbCourseCandidate[],
  headerText: string,
  portal: string,
  courseNames: ReadonlyMap<string, string>,
  assignmentTitle: string,
): string {
  let linkHref: string | null = null;
  let linkTitle = '';
  let linkText = '';
  for (const candidate of breadcrumbLinks) {
    const validated = validatePortalLink(candidate.href, portal, true);
    if (!validated) continue;
    linkHref = validated;
    linkTitle = normalizeText(candidate.title);
    linkText = normalizeText(candidate.text);
    break;
  }

  const idKey = linkHref ? courseIdKey(linkHref) : null;
  const mapped = normalizeText((linkHref ? courseNames.get(linkHref) : undefined) ?? (idKey ? courseNames.get(idKey) : undefined) ?? '');
  const isMappedBetter = Boolean(mapped) && (
    !linkText
    || (!looksLikeShortname(mapped) && (looksLikeShortname(linkText) || mapped.length >= linkText.length))
    || (looksLikeShortname(mapped) === looksLikeShortname(linkText) && mapped.length > linkText.length)
  );
  if (isMappedBetter && (!linkTitle || !looksLikeShortname(mapped) || linkTitle.length <= mapped.length)) {
    return mapped;
  }

  if (
    linkTitle
    && (!linkText
      || (looksLikeShortname(linkText) && !looksLikeShortname(linkTitle))
      || (looksLikeShortname(linkText) === looksLikeShortname(linkTitle) && linkTitle.length > linkText.length))
  ) {
    return linkTitle;
  }

  const normalizedHeaderText = normalizeText(headerText);
  const normalizedAssignmentTitle = normalizeMatchKey(assignmentTitle);
  const usableHeader = normalizedHeaderText && normalizeMatchKey(normalizedHeaderText) !== normalizedAssignmentTitle
    ? normalizedHeaderText
    : '';
  if (usableHeader && (!linkText || looksLikeShortname(linkText))) {
    return usableHeader;
  }

  return linkText || mapped || linkTitle || usableHeader;
}

async function resolveCourseName(
  page: Page,
  portal: string,
  courseNames: ReadonlyMap<string, string>,
  assignmentTitle: string,
): Promise<string> {
  const breadcrumbLinks = await page
    .locator('.breadcrumb a[href*="/course/view.php"], nav[aria-label] a[href*="/course/view.php"]')
    .evaluateAll((nodes) => nodes.map((node) => ({
      href: node.getAttribute('href') ?? '',
      title: node.getAttribute('title') ?? '',
      text: node.textContent ?? '',
    })));
  const headerText = await page.locator('.page-header-headings').first().innerText().catch(() => '');
  return resolveCourseNameFromExtracted(breadcrumbLinks, headerText, portal, courseNames, assignmentTitle);
}

async function hasOpenSubmissionAction(page: Page): Promise<boolean> {
  return page
    .locator('button, input[type="submit"], a.btn, a[href*="action=editsubmission"]')
    .evaluateAll((nodes) =>
      nodes.some((node) => {
        const href = node.getAttribute('href') ?? '';
        if (href.includes('action=editsubmission')) return true;
        const label = (
          node.textContent
          || (node as HTMLInputElement).value
          || ''
        ).replace(/\s+/g, ' ').trim();
        return /^(?:agregar entrega|a[ñn]adir env[ií]o|editar entrega|add submission|edit submission)$/i.test(label);
      }),
    );
}

async function extractDeadline(page: Page): Promise<string | null> {
  const tableCandidates = await page.locator('.submissionstatustable tr').evaluateAll((rows) => {
    const labelPattern = /^(?:fecha de entrega|fecha l[ií]mite|vencimiento|cierre|due(?:\s+date)?)$/i;
    const found: string[] = [];
    for (const row of rows) {
      const firstCell = row.querySelector('th, td');
      const label = (firstCell?.textContent ?? '').replace(/\s+/g, ' ').trim().replace(/:$/, '');
      if (!labelPattern.test(label)) continue;
      const value = (row.querySelector('td:last-child')?.textContent ?? '').replace(/\s+/g, ' ').trim();
      if (value) found.push(value);
    }
    return found;
  });

  const activityDateCandidates = await page.locator('.activity-dates, [data-region="activity-dates"]').evaluateAll((containers) => {
    const labelPattern = /^(?:cierre|vencimiento|fecha de entrega|fecha l[ií]mite|due(?:\s+date)?)\s*:\s*(.+)$/i;
    const found: string[] = [];
    const seen = new Set<string>();
    const pushIfMatch = (raw: string) => {
      const collapsed = raw.replace(/\s+/g, ' ').trim();
      const match = collapsed.match(labelPattern);
      if (!match?.[1]) return;
      const value = match[1].trim();
      if (value && !seen.has(value)) {
        seen.add(value);
        found.push(value);
      }
    };
    for (const container of containers) {
      const rows = Array.from(container.querySelectorAll('div, p, li, tr')).filter(
        (el) => !el.querySelector('div, p, li, tr'),
      );
      if (rows.length > 0) {
        for (const row of rows) pushIfMatch(row.textContent ?? '');
      } else {
        for (const line of (container.textContent ?? '').split(/\r?\n/)) pushIfMatch(line);
      }
    }
    return found;
  });

  for (const candidate of [...tableCandidates, ...activityDateCandidates]) {
    const parsed = parseMoodleDeadline(candidate);
    if (parsed) return parsed;
  }
  return null;
}

function canonicalizeAssignmentUrl(rawUrl: string, portal: string): string | null {
  const validated = validatePortalLink(rawUrl, portal, true);
  if (!validated) return null;
  try {
    const parsed = new URL(validated);
    if (!parsed.pathname.endsWith('/mod/assign/view.php')) return null;
    const id = parsed.searchParams.get('id')?.trim();
    if (!id || !/^\d+$/.test(id)) return null;
    const canonical = new URL(parsed.pathname, parsed.origin);
    canonical.searchParams.set('id', id);
    return validatePortalLink(canonical.href, portal, true);
  } catch {
    return null;
  }
}

async function extractAssignmentTitle(page: Page): Promise<string> {
  const candidates = [
    page.locator('.page-header-headings h1').first(),
    page.locator('[role="main"] h1').first(),
    page.locator('h1').last(),
  ];
  for (const locator of candidates) {
    if ((await locator.count()) > 0) {
      const text = normalizeText(await locator.innerText().catch(() => ''));
      if (text) return text;
    }
  }
  return '';
}

async function isRestrictedActivity(page: Page): Promise<boolean> {
  if ((await page.locator('.submissionstatustable').count()) > 0) return false;
  return (await page.locator('.errorbox, .errormessage, [data-rel="fatalerror"], .availabilityinfo').count()) > 0;
}

export interface CaptureAssignmentsOutcome {
  assignments: CapturedAssignment[];
  submittedExternalIds: string[];
}

export async function captureAssignments(page: Page, portal: string): Promise<CapturedAssignment[]> {
  return (await captureAssignmentsDetailed(page, portal)).assignments;
}

async function fetchCoursePageViaFetch(page: Page, url: string, portal: string) {
  return runPortalFetchWithRetry(url, portal, (safeUrl, timeoutMs) =>
    page.evaluate(async ({ targetUrl, requestTimeoutMs }) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
      try {
        const res = await fetch(targetUrl, {
          method: 'GET',
          credentials: 'include',
          mode: 'same-origin',
          redirect: 'follow',
          signal: controller.signal,
        });
        const finalUrl = res.url || targetUrl;
        if (!res.ok) return { kind: 'http_error' as const, status: res.status, finalUrl };
        const doc = new DOMParser().parseFromString(await res.text(), 'text/html');
        if (doc.querySelector('body.notloggedin, form#login, input[name="username"]')) {
          return { kind: 'session_expired' as const, finalUrl };
        }
        const hasLoginPrompt = doc.querySelector('.logininfo a[href*="/login/"], .usermenu .login a[href*="/login/"]');
        if (hasLoginPrompt && !doc.querySelector('body.loggedin, .usermenu a[href*="/user/profile.php"]')) {
          return { kind: 'session_expired' as const, finalUrl };
        }
        const resolveAll = (selector: string) =>
          Array.from(doc.querySelectorAll(selector))
            .map((node) => node.getAttribute('href') ?? '')
            .filter(Boolean)
            .map((href) => {
              try { return new URL(href, finalUrl).href; } catch { return ''; }
            })
            .filter(Boolean);
        const h1List = doc.querySelectorAll('h1');
        const lastH1 = h1List.length ? h1List[h1List.length - 1] : null;
        const headingEl = doc.querySelector('.page-header-headings h1') ?? doc.querySelector('#page-header h1') ?? lastH1;
        return {
          kind: 'ok' as const,
          finalUrl,
          data: {
            heading: headingEl?.textContent ?? '',
            activityHrefs: resolveAll('a[href*="/mod/assign/view.php"]'),
            courseHrefs: resolveAll('a[href*="/course/view.php"]'),
            userHrefs: resolveAll('a[href*="/user/view.php"]'),
            nextHrefs: resolveAll('.pagination a[href], .paging a[href], a[rel="next"]'),
          },
        };
      } finally {
        clearTimeout(timer);
      }
    }, { targetUrl: safeUrl, requestTimeoutMs: timeoutMs }),
  );
}

async function fetchActivityPageViaFetch(page: Page, url: string, portal: string) {
  return runPortalFetchWithRetry(url, portal, (safeUrl, timeoutMs) =>
    page.evaluate(async ({ targetUrl, requestTimeoutMs }) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
      try {
        const res = await fetch(targetUrl, {
          method: 'GET',
          credentials: 'include',
          mode: 'same-origin',
          redirect: 'follow',
          signal: controller.signal,
        });
        const finalUrl = res.url || targetUrl;
        if (!res.ok) return { kind: 'http_error' as const, status: res.status, finalUrl };
        const doc = new DOMParser().parseFromString(await res.text(), 'text/html');
        if (doc.querySelector('body.notloggedin, form#login, input[name="username"]')) {
          return { kind: 'session_expired' as const, finalUrl };
        }
        const hasLoginPrompt = doc.querySelector('.logininfo a[href*="/login/"], .usermenu .login a[href*="/login/"]');
        if (hasLoginPrompt && !doc.querySelector('body.loggedin, .usermenu a[href*="/user/profile.php"]')) {
          return { kind: 'session_expired' as const, finalUrl };
        }

        const hasSubmissionStatusTable = doc.querySelectorAll('.submissionstatustable').length > 0;
        const hasRestrictionMarker = doc.querySelectorAll('.errorbox, .errormessage, [data-rel="fatalerror"], .availabilityinfo').length > 0;

        let rawStatus = '';
        const statusTableCandidates: string[] = [];
        const tableLabelPattern = /^(?:fecha de entrega|fecha l[ií]mite|vencimiento|cierre|due(?:\s+date)?)$/i;
        const statusLabelPattern = /^(?:estado de la entrega|estado de entrega|submission status)$/i;
        for (const row of doc.querySelectorAll('.submissionstatustable tr')) {
          const firstCell = row.querySelector('th, td');
          const label = (firstCell?.textContent ?? '').replace(/\s+/g, ' ').trim().replace(/:$/, '');
          const value = (row.querySelector('td:last-child')?.textContent ?? '').replace(/\s+/g, ' ').trim();
          if (!rawStatus && statusLabelPattern.test(label)) rawStatus = value;
          if (tableLabelPattern.test(label) && value) statusTableCandidates.push(value);
        }

        const activityDateCandidates: string[] = [];
        const seenDates = new Set<string>();
        const activityDatePattern = /^(?:cierre|vencimiento|fecha de entrega|fecha l[ií]mite|due(?:\s+date)?)\s*:\s*(.+)$/i;
        const pushDate = (raw: string) => {
          const collapsed = raw.replace(/\s+/g, ' ').trim();
          const match = collapsed.match(activityDatePattern);
          if (!match?.[1]) return;
          const value = match[1].trim();
          if (value && !seenDates.has(value)) {
            seenDates.add(value);
            activityDateCandidates.push(value);
          }
        };
        for (const container of doc.querySelectorAll('.activity-dates, [data-region="activity-dates"]')) {
          const rows = Array.from(container.querySelectorAll('div, p, li, tr')).filter(
            (el) => !el.querySelector('div, p, li, tr'),
          );
          if (rows.length > 0) {
            for (const row of rows) pushDate(row.textContent ?? '');
          } else {
            for (const line of (container.textContent ?? '').split(/\r?\n/)) pushDate(line);
          }
        }

        const h1List = doc.querySelectorAll('h1');
        const lastH1 = h1List.length ? h1List[h1List.length - 1] : null;
        const titleEl = doc.querySelector('.page-header-headings h1') ?? doc.querySelector('[role="main"] h1') ?? lastH1;
        const breadcrumbLinks = Array.from(
          doc.querySelectorAll('.breadcrumb a[href*="/course/view.php"], nav[aria-label] a[href*="/course/view.php"]'),
        ).map((node) => {
          const rawHref = node.getAttribute('href') ?? '';
          let resolvedHref = rawHref;
          try { if (rawHref) resolvedHref = new URL(rawHref, finalUrl).href; } catch { /* keep raw */ }
          return {
            href: resolvedHref,
            title: node.getAttribute('title') ?? '',
            text: node.textContent ?? '',
          };
        });
        const pageHeaderText = doc.querySelector('.page-header-headings')?.textContent ?? '';
        const hasOpenSubmission = Array.from(
          doc.querySelectorAll('button, input[type="submit"], a.btn, a[href*="action=editsubmission"]'),
        ).some((node) => {
          const href = node.getAttribute('href') ?? '';
          if (href.includes('action=editsubmission')) return true;
          const label = (node.textContent || node.getAttribute('value') || '').replace(/\s+/g, ' ').trim();
          return /^(?:agregar entrega|a[ñn]adir env[ií]o|editar entrega|add submission|edit submission)$/i.test(label);
        });

        return {
          kind: 'ok' as const,
          finalUrl,
          data: {
            hasSubmissionStatusTable,
            hasRestrictionMarker,
            rawStatus,
            title: titleEl?.textContent ?? '',
            breadcrumbLinks,
            pageHeaderText,
            deadlineCandidates: [...statusTableCandidates, ...activityDateCandidates],
            hasOpenSubmission,
          },
        };
      } finally {
        clearTimeout(timer);
      }
    }, { targetUrl: safeUrl, requestTimeoutMs: timeoutMs }),
  );
}

export async function captureAssignmentsDetailed(page: Page, portal: string): Promise<CaptureAssignmentsOutcome> {
  const courses = new Set<string>();
  const courseNames = new Map<string, string>();
  const activities = new Set<string>();
  const visited = new Set<string>();
  const myUrl = new URL('my/', portal).href;
  const myCoursesUrl = new URL('my/courses.php', portal).href;
  const queue = [myUrl, myCoursesUrl];
  let seededProfileFallback = false;

  const recordCourseAndLinks = (
    url: string,
    finalUrlRaw: string,
    heading: string,
    activityHrefs: string[],
    courseHrefs: string[],
    userHrefs: string[],
    nextHrefs: string[],
  ) => {
    const targetPathname = new URL(url).pathname;
    const currentPathname = new URL(finalUrlRaw).pathname;
    const idKey = courseIdKey(url) ?? courseIdKey(finalUrlRaw);
    if (idKey) {
      const finalUrl = validatePortalLink(finalUrlRaw, portal, true);
      recordCourseName(courseNames, [url, finalUrl, idKey], heading);
    }
    for (const rawActivity of activityHrefs) {
      const canonical = canonicalizeAssignmentUrl(rawActivity, portal);
      if (canonical) activities.add(canonical);
    }
    for (const rawCourse of courseHrefs) {
      const course = validatePortalLink(rawCourse, portal, true);
      if (course && !courses.has(course)) { courses.add(course); queue.push(course); }
    }
    if (targetPathname.endsWith('/user/profile.php') || currentPathname.endsWith('/user/profile.php')) {
      for (const rawUser of userHrefs) {
        const userLink = validatePortalLink(rawUser, portal, true);
        if (!userLink) continue;
        const courseId = new URL(userLink).searchParams.get('course')?.trim();
        if (!courseId || !/^\d+$/.test(courseId)) continue;
        const canonicalCourse = validatePortalLink(new URL(`course/view.php?id=${courseId}`, portal).href, portal, true);
        if (canonicalCourse && !courses.has(canonicalCourse)) {
          courses.add(canonicalCourse);
          queue.push(canonicalCourse);
        }
      }
    }
    for (const rawNext of nextHrefs) {
      const next = validatePortalLink(rawNext, portal, true);
      if (next && !visited.has(next)) queue.push(next);
    }
    if (!seededProfileFallback && visited.has(myUrl) && visited.has(myCoursesUrl) && courses.size === 0) {
      seededProfileFallback = true;
      const profileUrl = validatePortalLink(new URL('user/profile.php', portal).href, portal, true);
      if (profileUrl && !visited.has(profileUrl)) queue.push(profileUrl);
    }
    if (courses.size > 50 || activities.size > 500) throw new Error('Capture activity limit exceeded');
  };

  const inspectCourseOrDashboardPage = async (targetPage: Page, url: string) => {
    await targetPage.goto(url, { waitUntil: 'domcontentloaded' });
    await requirePortalPage(targetPage, portal);
    const targetPathname = new URL(url).pathname;
    const currentPathname = new URL(targetPage.url()).pathname;
    const isDashboardPage = /\/my\/(?:index\.php|courses\.php)?$/.test(targetPathname)
      || /\/my\/(?:index\.php|courses\.php)?$/.test(currentPathname);
    if (isDashboardPage) {
      await targetPage.locator('a[href*="/course/view.php"]').first().waitFor({ state: 'attached', timeout: 2500 }).catch(() => undefined);
    }
    const idKey = courseIdKey(url) ?? courseIdKey(targetPage.url());
    const heading = idKey ? await extractCourseHeading(targetPage) : '';
    const activityHrefs = await links(targetPage, 'a[href*="/mod/assign/view.php"]', portal);
    const courseHrefs = await links(targetPage, 'a[href*="/course/view.php"]', portal);
    const userHrefs = (targetPathname.endsWith('/user/profile.php') || currentPathname.endsWith('/user/profile.php'))
      ? await links(targetPage, 'a[href*="/user/view.php"]', portal)
      : [];
    const nextHrefs = await links(targetPage, '.pagination a[href], .paging a[href], a[rel="next"]', portal);
    recordCourseAndLinks(url, targetPage.url(), heading, activityHrefs, courseHrefs, userHrefs, nextHrefs);
  };

  // Phase 1: discover dashboards / profile fallback on the primary tab.
  while (queue.length && courses.size === 0) {
    const url = queue.shift()!;
    if (visited.has(url)) continue;
    if (visited.size >= 150) throw new Error('Capture pagination limit exceeded');
    visited.add(url);
    await inspectCourseOrDashboardPage(page, url);
  }

  // Phase 2: crawl discovered courses & pagination via fast SSR fetch() (concurrency = 2, zero extra tabs).
  if (queue.length > 0) {
    let activeWorkers = 0;
    const nextCourseUrl = (): string | undefined => {
      while (queue.length) {
        const candidate = queue.shift()!;
        if (visited.has(candidate)) continue;
        if (visited.size >= 150) throw new Error('Capture pagination limit exceeded');
        visited.add(candidate);
        return candidate;
      }
      return undefined;
    };
    const courseWorkers = Array.from({ length: 2 }, async () => {
      for (;;) {
        const nextUrl = nextCourseUrl();
        if (!nextUrl) {
          if (activeWorkers === 0) return;
          await new Promise((resolve) => setTimeout(resolve, 25));
          continue;
        }
        activeWorkers += 1;
        try {
          const { finalUrl, data } = await fetchCoursePageViaFetch(page, nextUrl, portal);
          recordCourseAndLinks(
            nextUrl,
            finalUrl,
            normalizeText(data.heading),
            data.activityHrefs,
            data.courseHrefs,
            data.userHrefs,
            data.nextHrefs,
          );
        } finally {
          activeWorkers -= 1;
        }
      }
    });
    await Promise.all(courseWorkers);
  }

  // Phase 3: inspect discovered assignment pages via fast SSR fetch() (concurrency = 2, DOM fallback only if needed).
  const assignments: CapturedAssignment[] = [];
  const submittedExternalIds: string[] = [];
  const domFallbackUrls: string[] = [];
  const activityList = Array.from(activities);
  if (activityList.length > 0) {
    const workerCount = Math.min(2, activityList.length);
    let cursor = 0;
    await Promise.all(Array.from({ length: workerCount }, async () => {
      for (;;) {
        const index = cursor;
        if (index >= activityList.length) return;
        cursor += 1;
        const activityUrl = activityList[index]!;
        const { data } = await fetchActivityPageViaFetch(page, activityUrl, portal);
        const title = normalizeText(data.title);
        if (!data.hasSubmissionStatusTable && !data.hasRestrictionMarker && !title) {
          domFallbackUrls.push(activityUrl);
          continue;
        }
        if (!data.hasSubmissionStatusTable && data.hasRestrictionMarker) continue;
        const state = classifySubmissionStatus(normalizeText(data.rawStatus));
        const externalId = new URL(activityUrl).searchParams.get('id');
        if (state === 'submitted') {
          if (externalId && /^\d+$/.test(externalId)) submittedExternalIds.push(externalId);
          continue;
        }
        if (state === 'closed') continue;
        const course = resolveCourseNameFromExtracted(
          data.breadcrumbLinks,
          data.pageHeaderText,
          portal,
          courseNames,
          title,
        );
        if (!externalId || !/^\d+$/.test(externalId) || !title || !course) throw new Error('Missing assignment identity');
        let parsedDeadline: string | null = null;
        for (const candidate of data.deadlineCandidates) {
          const parsed = parseMoodleDeadline(candidate);
          if (parsed) { parsedDeadline = parsed; break; }
        }
        const deadline = parsedDeadline
          && !visibleDeadline(parsedDeadline, new Date())
          && data.hasOpenSubmission
          ? null
          : parsedDeadline;
        assignments.push({ externalId, title, course, activityUrl, deadline, destination: 'aula_virtual' });
      }
    }));

    for (const activityUrl of domFallbackUrls) {
      await page.goto(activityUrl, { waitUntil: 'domcontentloaded' });
      await requirePortalPage(page, portal);
      if (await isRestrictedActivity(page)) continue;
      const observation = await assignmentObservation(page);
      const externalId = new URL(activityUrl).searchParams.get('id');
      if (observation.state === 'submitted') {
        if (externalId && /^\d+$/.test(externalId)) submittedExternalIds.push(externalId);
        continue;
      }
      if (observation.state === 'closed') continue;
      const title = await extractAssignmentTitle(page);
      const course = await resolveCourseName(page, portal, courseNames, title);
      if (!externalId || !/^\d+$/.test(externalId) || !title || !course) throw new Error('Missing assignment identity');
      const parsedDeadline = await extractDeadline(page);
      const deadline = parsedDeadline
        && !visibleDeadline(parsedDeadline, new Date())
        && await hasOpenSubmissionAction(page)
        ? null
        : parsedDeadline;
      assignments.push({ externalId, title, course, activityUrl, deadline, destination: 'aula_virtual' });
    }
  }
  return { assignments, submittedExternalIds };
}

async function assignmentObservation(page: Page) {
  const rawStatus = await page.locator('.submissionstatustable tr').evaluateAll((rows) => {
    const row = rows.find((node) => {
      const label = (node.querySelector('th,td')?.textContent ?? '').replace(/\s+/g, ' ').trim().replace(/:$/, '');
      return /^(estado de la entrega|estado de entrega|submission status)$/i.test(label);
    });
    return (row?.querySelector('td:last-child')?.textContent ?? '').replace(/\s+/g, ' ').trim();
  });
  const visibleStatus = normalizeText(rawStatus);
  const state = classifySubmissionStatus(visibleStatus);
  const attachments = await page.locator('.submissionstatustable').evaluateAll((tables) => {
    const headerPattern = /^(archivos enviados|env[ií]os de archivo|file submissions|archivos de entrega)/i;
    const collect = (anchors: Iterable<Element>) => {
      const seen = new Set<string>();
      const items: Array<{ name: string; href: string }> = [];
      for (const node of anchors) {
        const href = node.getAttribute('href')?.trim() ?? '';
        if (!href || !href.includes('pluginfile.php')) continue;
        if (/\/mod_assign\/intro(?:attachment)?\//i.test(href)) continue;
        const name = (node.textContent ?? '').replace(/\s+/g, ' ').trim();
        if (!name) continue;
        const key = `${name}\0${href}`;
        if (seen.has(key)) continue;
        seen.add(key);
        items.push({ name, href });
      }
      return items;
    };

    const rowAnchors: Element[] = [];
    let matchedRowCount = 0;
    for (const table of tables) {
      for (const row of table.querySelectorAll('tr')) {
        const header = (row.querySelector('th, td')?.textContent ?? '').replace(/\s+/g, ' ').trim().replace(/:$/, '');
        if (!headerPattern.test(header)) continue;
        matchedRowCount += 1;
        rowAnchors.push(...row.querySelectorAll('a[href*="pluginfile.php"]'));
      }
    }
    if (matchedRowCount > 0) return collect(rowAnchors);

    const fallbackAnchors: Element[] = [];
    for (const table of tables) {
      fallbackAnchors.push(...table.querySelectorAll('.fileuploadsubmission a[href*="pluginfile.php"], .file a[href*="pluginfile.php"]'));
    }
    return collect(fallbackAnchors);
  });
  return { visibleStatus, state, attachments };
}

const SUBMIT_CONTROL_PATTERN = /^(enviar tarea|enviar env[ií]o|enviar trabajo|entregar tarea|submit assignment)$/i;
const CONFIRM_CONTROL_PATTERN = /^(continuar|continue|confirmar|confirm)$/i;

function actionControl(page: Page, pattern: RegExp): Locator {
  const buttonsAndLinks = page.locator('button:visible, a.btn:visible').filter({ hasText: pattern });
  const submitInputs = page.locator('input[type="submit"]').and(page.getByRole('button', { name: pattern }));
  return buttonsAndLinks.or(submitInputs);
}

async function clickSingle(locator: Locator) {
  if (await locator.count() !== 1) throw new Error('Expected one Moodle control');
  await locator.click();
}

export type ProofCaptureCallback = (png: Uint8Array, state: DeliveryPageObservation['state']) => Promise<string | null>;

export interface MoodleDeliveryPageOptions {
  captureProof?: ProofCaptureCallback;
  alwaysCaptureProof?: boolean;
}

const HEADLESS_DELIVERY_VIEWPORT = { width: 1280, height: 900 };
const MAX_VERIFICATION_ATTACHMENT_BYTES = 20 * 1024 * 1024;

function isSafeVerificationUrl(rawUrl: string, portal: string): boolean {
  const validated = validatePortalLink(rawUrl, portal, true);
  if (!validated) return false;
  return !/\/(?:login|auth\/oauth2)\//.test(new URL(validated).pathname);
}

async function fetchAttachmentSha256(page: Page, portal: string, href: string): Promise<string | undefined> {
  const validatedHref = validatePortalLink(href, portal, true);
  if (!validatedHref || !isSafeVerificationUrl(validatedHref, portal)) return undefined;

  try {
    const browserFetch = await page.evaluate(
      async ({ url, maxBytes, timeoutMs }) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const response = await fetch(url, {
            method: 'GET',
            credentials: 'include',
            mode: 'same-origin',
            redirect: 'manual',
            signal: controller.signal,
          });
          if (response.type === 'opaqueredirect' || !response.ok) return { kind: 'rejected' as const };
          const declaredLength = Number(response.headers.get('content-length') ?? '');
          if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
            return { kind: 'rejected' as const };
          }
          let bytes: Uint8Array<ArrayBuffer>;
          if (response.body) {
            const reader = response.body.getReader();
            const chunks: Uint8Array[] = [];
            let total = 0;
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (!value) continue;
              total += value.byteLength;
              if (total > maxBytes) {
                await reader.cancel().catch(() => undefined);
                return { kind: 'rejected' as const };
              }
              chunks.push(value);
            }
            bytes = new Uint8Array(new ArrayBuffer(total));
            let offset = 0;
            for (const chunk of chunks) {
              bytes.set(chunk, offset);
              offset += chunk.byteLength;
            }
          } else {
            const buffer = await response.arrayBuffer();
            if (buffer.byteLength > maxBytes) return { kind: 'rejected' as const };
            bytes = new Uint8Array(buffer);
          }
          if (bytes.byteLength === 0 || !crypto?.subtle) return { kind: 'rejected' as const };
          const digest = await crypto.subtle.digest('SHA-256', bytes);
          const sha256 = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
          return { kind: 'ok' as const, finalUrl: response.url || url, sha256 };
        } catch {
          return { kind: 'error' as const };
        } finally {
          clearTimeout(timer);
        }
      },
      { url: validatedHref, maxBytes: MAX_VERIFICATION_ATTACHMENT_BYTES, timeoutMs: 10_000 },
    );

    if (browserFetch.kind === 'ok') {
      if (!isSafeVerificationUrl(browserFetch.finalUrl, portal)) return undefined;
      return /^[a-f0-9]{64}$/.test(browserFetch.sha256) ? browserFetch.sha256 : undefined;
    }
    if (browserFetch.kind === 'rejected') return undefined;
  } catch {
    // Fall through to Playwright APIRequestContext read-only GET when page evaluation is unavailable.
  }

  try {
    const response = await page.request.get(validatedHref, { timeout: 10_000, maxRedirects: 0 });
    if (!response.ok() || !isSafeVerificationUrl(response.url(), portal)) return undefined;
    const declaredLength = Number(response.headers()['content-length'] ?? '');
    if (Number.isFinite(declaredLength) && declaredLength > MAX_VERIFICATION_ATTACHMENT_BYTES) return undefined;
    const body = await response.body();
    if (body.byteLength === 0 || body.byteLength > MAX_VERIFICATION_ATTACHMENT_BYTES) return undefined;
    return createHash('sha256').update(body).digest('hex');
  } catch {
    return undefined;
  }
}

export class MoodleDeliveryPage implements DeliveryPageEditor {
  private mutated = false;

  constructor(
    private readonly page: Page,
    private readonly portal: string,
    private readonly expectedIdentity: string,
    private readonly target: DeliveryTarget,
    private readonly closeContext: () => Promise<void>,
    private readonly options: MoodleDeliveryPageOptions = {},
  ) {}

  async inspect(): Promise<DeliveryPageObservation> {
    const viewport = this.page.viewportSize();
    if (!viewport || viewport.width < HEADLESS_DELIVERY_VIEWPORT.width || viewport.height < HEADLESS_DELIVERY_VIEWPORT.height) {
      await this.page.setViewportSize(HEADLESS_DELIVERY_VIEWPORT).catch(() => undefined);
    }
    await this.page.goto(this.target.activityUrl, { waitUntil: 'domcontentloaded' });
    await verifyIdentity(this.page, this.portal, this.expectedIdentity);
    const url = new URL(this.page.url());
    const observed = await assignmentObservation(this.page);
    let attachments: Array<{ name: string; sha256?: string }> = observed.attachments.map(({ name }) => ({ name }));
    if (this.options.alwaysCaptureProof && observed.state === 'submitted' && observed.attachments.length === 1) {
      const only = observed.attachments[0]!;
      const sha256 = await fetchAttachmentSha256(this.page, this.portal, only.href);
      attachments = [sha256 ? { name: only.name, sha256 } : { name: only.name }];
    }
    const shouldCapture = Boolean(this.options.captureProof) && (
      this.options.alwaysCaptureProof
      || this.mutated
      || observed.state === 'submitted'
      || (observed.state === 'draft' && observed.attachments.length > 0)
      || observed.state === 'closed'
    );
    const proof = shouldCapture ? await this.captureVisualProof(observed.state) : null;
    return {
      visibleStatus: observed.visibleStatus,
      state: observed.state,
      attachments,
      accountId: this.target.accountId,
      externalId: url.searchParams.get('id') ?? '',
      activityUrl: url.href,
      ...(proof ?? {}),
    };
  }

  private async captureVisualProof(state: DeliveryPageObservation['state']): Promise<{ proofKey: string; capturedAt: string } | null> {
    if (!this.options.captureProof) return null;
    try {
      const png = await this.takeProofScreenshot();
      if (!png || png.byteLength === 0) return null;
      const proofKey = await this.options.captureProof(png, state);
      if (!proofKey) return null;
      return { proofKey, capturedAt: new Date().toISOString() };
    } catch {
      // Visual proof capture must never fail or alter a Moodle delivery verdict.
      return null;
    }
  }

  private async takeProofScreenshot(): Promise<Uint8Array> {
    for (const selector of ['.submissionstatustable', '#region-main']) {
      const target = this.page.locator(selector).first();
      try {
        if ((await target.count()) > 0 && await target.isVisible()) {
          const box = await target.boundingBox();
          if (box && box.width > 0 && box.height > 0 && box.height <= 2400) {
            return await target.screenshot({ type: 'png', animations: 'disabled', timeout: 5_000 });
          }
        }
      } catch {
        // Fall through to the next selector or full viewport capture.
      }
    }
    return this.page.screenshot({ type: 'png', fullPage: false, animations: 'disabled', timeout: 5_000 });
  }

  async attachAndSave(attachment: AuthorizedAttachment): Promise<void> {
    // Read/hash once and upload those bytes under the authorized original name.
    const payload = await authorizedPdf(attachment);
    await verifyIdentity(this.page, this.portal, this.expectedIdentity);
    const edit = new URL(this.target.activityUrl);
    edit.searchParams.set('action', 'editsubmission');
    await this.page.goto(edit.href, { waitUntil: 'domcontentloaded' });
    await requirePortalPage(this.page, this.portal);

    const pendingRepoLists = new Set<Request>();
    const onRequest = (req: Request) => {
      if (isReadOnlyRepoListRequest(req, this.portal)) pendingRepoLists.add(req);
      if (!isReadOnlyMoodleRequest(req, this.portal)) this.mutated = true;
    };
    const onRequestDone = (req: Request) => {
      pendingRepoLists.delete(req);
    };
    this.page.on('request', onRequest);
    this.page.on('requestfinished', onRequestDone);
    this.page.on('requestfailed', onRequestDone);
    try {
      const fileManager = this.page.locator('.filemanager:not(.fp-select)');
      const hasFileManager = (await fileManager.count()) > 0;
      if (hasFileManager) {
        await this.page.locator('.filemanager:not(.fp-select):not(.fm-loading):not(.fm-updating)').first().waitFor({ state: 'visible', timeout: 5_000 }).catch(() => undefined);
      }
      const uploadedEntry = fileManager.locator('.fp-file:not(.fp-folder), .fp-tableview .fp-filename-icon, .fp-treeview .fp-filename-icon');
      if (await uploadedEntry.count() > 0) throw new Error('Existing draft must not be replaced');

      const focusedUploadInput = this.page.locator('.moodle-dialogue-focused .fp-upload-form input[type="file"]:visible');
      const visibleUploadInput = this.page.locator('.fp-upload-form input[type="file"]:visible');
      const loadingIndicator = this.page.locator(
        '.moodle-dialogue-focused .fp-content-loading:visible, .moodle-dialogue-focused .fp-loading:visible, .filepicker .fp-content-loading:visible, .filepicker .fp-loading:visible',
      );

      const waitForRepoListsToSettle = async (timeoutMs: number): Promise<void> => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (pendingRepoLists.size === 0 && (await loadingIndicator.count()) === 0) {
            // Allow YUI core_filepicker DOM rebuilds from completed action=list responses to flush.
            await this.page.waitForTimeout(80);
            if (pendingRepoLists.size === 0 && (await loadingIndicator.count()) === 0) return;
          }
          const remaining = deadline - Date.now();
          if (remaining <= 0) break;
          if (pendingRepoLists.size === 0 && (await loadingIndicator.count()) > 0) {
            await loadingIndicator.first().waitFor({ state: 'hidden', timeout: Math.min(remaining, 1_000) }).catch(() => undefined);
          } else {
            await this.page.waitForTimeout(Math.min(remaining, 50));
          }
        }
      };

      if (hasFileManager && (await focusedUploadInput.count()) === 0 && (await visibleUploadInput.count()) === 0) {
        const visibleAddButton = fileManager.locator('.fp-btn-add a:visible, .fp-btn-add button:visible');
        const addButton = (await visibleAddButton.count()) > 0
          ? visibleAddButton
          : fileManager.locator('.fp-btn-add a, .fp-btn-add button');
        if ((await addButton.count()) > 0) {
          await clickSingle(addButton);
          const repoArea = this.page.locator('.moodle-dialogue-focused .fp-repo-area:visible, .fp-repo-area:visible');
          await repoArea.or(focusedUploadInput).or(visibleUploadInput).first().waitFor({ state: 'visible', timeout: 5_000 }).catch(() => undefined);
          await waitForRepoListsToSettle(5_000);

          const activeUploadRepo = this.page.locator(
            '.moodle-dialogue-focused .fp-repo-area .fp-repo.active:visible, .fp-repo-area .fp-repo.active:visible',
          ).filter({ hasText: /subir un archivo|upload a file/i });

          // If Moodle's recentrepository already selected "Subir un archivo", wait for its auto-load
          // to render the upload form instead of firing a duplicate repository_ajax.php?action=list.
          if (
            (await focusedUploadInput.count()) === 0
            && (await visibleUploadInput.count()) === 0
            && (await activeUploadRepo.count()) > 0
          ) {
            await focusedUploadInput.or(visibleUploadInput).first().waitFor({ state: 'visible', timeout: 5_000 }).catch(() => undefined);
            await waitForRepoListsToSettle(5_000);
          }

          if ((await focusedUploadInput.count()) === 0 && (await visibleUploadInput.count()) === 0) {
            const focusedRepo = this.page.locator('.moodle-dialogue-focused .fp-repo-area .fp-repo:visible').filter({ hasText: /subir un archivo|upload a file/i });
            const visibleRepo = this.page.locator('.fp-repo-area .fp-repo:visible').filter({ hasText: /subir un archivo|upload a file/i });
            const fallbackRepo = this.page.locator('.fp-repo-area .fp-repo').filter({ hasText: /subir un archivo|upload a file/i });
            const repo = (await focusedRepo.count()) > 0 ? focusedRepo : (await visibleRepo.count()) > 0 ? visibleRepo : fallbackRepo;
            await clickSingle(repo);
            await focusedUploadInput.or(visibleUploadInput).first().waitFor({ state: 'visible', timeout: 5_000 }).catch(() => undefined);
            await waitForRepoListsToSettle(5_000);
          }
        }
      }

      const resolveUploadInput = async (): Promise<Locator> => {
        const inputCandidates: Locator[] = [
          focusedUploadInput,
          visibleUploadInput,
          this.page.locator('.moodle-dialogue-focused .fp-upload-form input[type="file"]'),
          this.page.locator('.fp-upload-form input[type="file"]'),
          this.page.locator('input[type="file"]:visible'),
          this.page.locator('input[type="file"]'),
        ];
        for (const candidate of inputCandidates) {
          const count = await candidate.count();
          if (count === 1) return candidate;
          if (count > 1 && (candidate === focusedUploadInput || candidate === visibleUploadInput)) {
            throw new Error('Ambiguous Moodle file upload');
          }
        }
        throw new Error('Ambiguous Moodle file upload');
      };

      const resolvePickerUploadBtn = async (): Promise<Locator | null> => {
        const focusedUploadBtn = this.page.locator('.moodle-dialogue-focused .fp-upload-btn:visible');
        const visibleUploadBtn = this.page.locator('.fp-upload-btn:visible');
        const btn = (await focusedUploadBtn.count()) > 0
          ? focusedUploadBtn
          : (await visibleUploadBtn.count()) > 0
            ? visibleUploadBtn
            : hasFileManager
              ? this.page.locator('.fp-upload-btn')
              : null;
        return btn && (await btn.count()) > 0 ? btn : null;
      };

      const fillSaveAsIfPresent = async (): Promise<void> => {
        const focusedSaveAs = this.page.locator('.moodle-dialogue-focused .fp-upload-form input[name="title"]:visible');
        const visibleSaveAs = this.page.locator('.fp-upload-form input[name="title"]:visible');
        const saveAs = (await focusedSaveAs.count()) === 1
          ? focusedSaveAs
          : (await visibleSaveAs.count()) === 1
            ? visibleSaveAs
            : this.page.locator('.fp-upload-form input[name="title"]');
        if ((await saveAs.count()) === 1) await saveAs.fill(attachment.originalName);
      };

      const hasAttachedFile = async (locator: Locator): Promise<boolean> => (
        locator.evaluate((el) => el instanceof HTMLInputElement && Boolean(el.files && el.files.length === 1)).catch(() => false)
      );

      let input = await resolveUploadInput();
      await input.setInputFiles(payload);

      const pickerUpload = await resolvePickerUploadBtn();
      if (pickerUpload) {
        await fillSaveAsIfPresent();
        await waitForRepoListsToSettle(3_000);
        input = await resolveUploadInput();
        if (!(await hasAttachedFile(input))) {
          await input.setInputFiles(payload);
          await fillSaveAsIfPresent();
          await waitForRepoListsToSettle(3_000);
          input = await resolveUploadInput();
        }
        if (!(await hasAttachedFile(input))) {
          throw new Error('Moodle filepicker cleared the selected file before upload');
        }
        const uploadBtn = await resolvePickerUploadBtn();
        if (!uploadBtn || (await uploadBtn.count()) !== 1) throw new Error('Expected one Moodle control');
        this.mutated = true;
        await uploadBtn.click();

        const errorDialog = this.page
          .locator('.moodle-dialogue-focused .fp-msg-error .fp-msg-text:visible, .moodle-dialogue-focused .fp-msg-error:visible, .moodle-exception-message:visible')
          .filter({ hasText: /\S/ });
        const uploadWait = uploadedEntry.first().waitFor({ state: 'visible', timeout: 25_000 }).then(
          () => ({ kind: 'uploaded' as const }),
          (error: unknown) => ({ kind: 'timeout' as const, error }),
        );
        const errorWait = errorDialog.first().waitFor({ state: 'visible', timeout: 25_000 }).then(
          async () => ({
            kind: 'error' as const,
            message: normalizeText(await errorDialog.first().innerText().catch(() => '')),
          }),
          () => uploadWait,
        );
        const outcome = await Promise.race([uploadWait, errorWait]);
        if (outcome.kind === 'timeout') throw outcome.error;
        if (outcome.kind === 'error') {
          throw new Error(`Moodle rejected file upload: ${outcome.message || 'upload rejected'}`);
        }
        await this.page.locator('.moodle-dialogue-focused').first().waitFor({ state: 'hidden', timeout: 5_000 }).catch(() => undefined);
      }
      this.mutated = true;
      await Promise.all([
        this.page.waitForURL((url) => url.href !== edit.href, { waitUntil: 'domcontentloaded' }).catch(() => this.page.waitForLoadState('domcontentloaded')),
        clickSingle(this.page.getByRole('button', { name: /^(guardar cambios|save changes)$/i })),
      ]);
      await requirePortalPage(this.page, this.portal);
    } finally {
      this.page.off('request', onRequest);
      this.page.off('requestfinished', onRequestDone);
      this.page.off('requestfailed', onRequestDone);
    }
  }

  hasMutated(): boolean { return this.mutated; }

  async submitForGrading(): Promise<void> {
    await verifyIdentity(this.page, this.portal, this.expectedIdentity);
    const onRequest = (req: Request) => {
      if (!isReadOnlyMoodleRequest(req, this.portal)) this.mutated = true;
    };
    this.page.on('request', onRequest);
    try {
      const submitControl = actionControl(this.page, SUBMIT_CONTROL_PATTERN);
      if (await submitControl.count() !== 1) throw new Error('Expected one Moodle control');
      const currentUrl = this.page.url();
      this.mutated = true;
      await Promise.all([
        this.page.waitForURL((url) => url.href !== currentUrl, { waitUntil: 'domcontentloaded' }).catch(() => this.page.waitForLoadState('domcontentloaded')),
        submitControl.click(),
      ]);
      if (this.page.url() === currentUrl) await this.page.waitForLoadState('domcontentloaded');
      await requirePortalPage(this.page, this.portal);
      // Do not attest to an authorship declaration on the student's behalf.
      if (await this.page.locator('input[name="submissionstatement"], #id_submissionstatement').count()) throw new Error('Student declaration requires manual verification');
      const confirm = actionControl(this.page, CONFIRM_CONTROL_PATTERN);
      if (await confirm.count() === 1) {
        const confirmUrl = this.page.url();
        await Promise.all([
          this.page.waitForURL((url) => url.href !== confirmUrl, { waitUntil: 'domcontentloaded' }).catch(() => this.page.waitForLoadState('domcontentloaded')),
          confirm.click(),
        ]);
        await requirePortalPage(this.page, this.portal);
      }
    } finally {
      this.page.off('request', onRequest);
    }
  }

  async removeSubmission(): Promise<void> {
    await verifyIdentity(this.page, this.portal, this.expectedIdentity);
    await this.page.goto(this.target.activityUrl, { waitUntil: 'domcontentloaded' });
    await requirePortalPage(this.page, this.portal);
    const initial = await assignmentObservation(this.page);
    if (initial.state === 'open' && initial.attachments.length === 0) return;

    const removePattern = /^(borrar entrega|eliminar entrega|quitar entrega|remove submission)$/i;
    const removeControl = actionControl(this.page, removePattern);
    if ((await removeControl.count()) !== 1) {
      throw new Error('Submission removal is not available in DUTIC');
    }

    const onRequest = (req: Request) => {
      if (!isReadOnlyMoodleRequest(req, this.portal)) this.mutated = true;
    };
    this.page.on('request', onRequest);
    try {
      const currentUrl = this.page.url();
      await Promise.all([
        this.page.waitForURL((url) => url.href !== currentUrl, { waitUntil: 'domcontentloaded' }).catch(() => this.page.waitForLoadState('domcontentloaded')),
        removeControl.click(),
      ]);
      if (this.page.url() === currentUrl) await this.page.waitForLoadState('domcontentloaded');
      await requirePortalPage(this.page, this.portal);

      const confirm = actionControl(this.page, CONFIRM_CONTROL_PATTERN);
      if ((await confirm.count()) === 1) {
        const confirmUrl = this.page.url();
        this.mutated = true;
        await Promise.all([
          this.page.waitForURL((url) => url.href !== confirmUrl, { waitUntil: 'domcontentloaded' }).catch(() => this.page.waitForLoadState('domcontentloaded')),
          confirm.click(),
        ]);
        await requirePortalPage(this.page, this.portal);
      }
    } finally {
      this.page.off('request', onRequest);
    }
  }

  close() { return this.closeContext(); }
}

const READONLY_MOODLE_AJAX_METHODS = new Set<string>([
  'core_course_get_enrolled_courses_by_timeline_classification',
  'core_course_get_recent_courses',
]);

function isSamePortalPathname(url: URL, portal: string, suffix: string): boolean {
  const normalizedRoot = new URL(portal);
  if (!normalizedRoot.pathname.endsWith('/')) normalizedRoot.pathname += '/';
  const expectedPathname = new URL(suffix, normalizedRoot).pathname;
  return (
    url.protocol === 'https:'
    && url.origin === normalizedRoot.origin
    && !url.username
    && !url.password
    && url.pathname === expectedPathname
  );
}

const MAX_READONLY_FORM_BYTES = 16_384;

function hasNoMutationPayloadOverride(req: Request): boolean {
  const headers = req.headers();
  const contentType = (headers['content-type'] ?? '').toLowerCase().trim();
  const mediaType = contentType.split(';', 1)[0]?.trim() ?? '';
  const isFormUrlEncoded = mediaType === 'application/x-www-form-urlencoded';
  const raw = req.postData();
  const buffer = req.postDataBuffer();
  const declaredLength = Number(headers['content-length'] ?? '');

  if (buffer && buffer.byteLength > MAX_READONLY_FORM_BYTES) return false;
  if (raw && raw.length > MAX_READONLY_FORM_BYTES) return false;
  if (Number.isFinite(declaredLength) && declaredLength > MAX_READONLY_FORM_BYTES) return false;

  if (!raw) {
    if (buffer && buffer.byteLength > 0) return false;
    if (Number.isFinite(declaredLength) && declaredLength > 0) return false;
    return mediaType === '' || isFormUrlEncoded;
  }

  if (!isFormUrlEncoded) return false;

  const params = new URLSearchParams(raw);
  for (const [key, value] of params) {
    const normalizedKey = key.trim().toLowerCase();
    if (normalizedKey === 'repo_upload_file') return false;
    if (normalizedKey === 'action' && value.trim().toLowerCase() !== 'list') return false;
  }
  return true;
}

function isReadOnlyRepoListRequest(req: Request, portal: string): boolean {
  if (req.isNavigationRequest() || req.method() !== 'POST') return false;
  try {
    const url = new URL(req.url());
    if (!isSamePortalPathname(url, portal, 'repository/repository_ajax.php')) return false;
    const actions = url.searchParams.getAll('action');
    if (actions.length !== 1 || actions[0] !== 'list') return false;
    return hasNoMutationPayloadOverride(req);
  } catch {
    return false;
  }
}

function isReadOnlyMoodleRequest(req: Request, portal: string): boolean {
  if (['GET', 'HEAD'].includes(req.method())) return true;
  if (isAllowedReadOnlyMoodleAjax(req, portal)) return true;
  if (req.isNavigationRequest() || req.method() !== 'POST') return false;
  try {
    const url = new URL(req.url());
    const actions = url.searchParams.getAll('action');
    if (actions.length !== 1 || actions[0] !== 'list') return false;
    const isRepoOrDraftList = isSamePortalPathname(url, portal, 'repository/repository_ajax.php')
      || isSamePortalPathname(url, portal, 'repository/draftfiles_ajax.php');
    return isRepoOrDraftList && hasNoMutationPayloadOverride(req);
  } catch {
    return false;
  }
}

function isAllowedReadOnlyMoodleAjax(request: Request, portal: string): boolean {
  if (request.isNavigationRequest() || request.method() !== 'POST') return false;
  try {
    const url = new URL(request.url());
    if (!isSamePortalPathname(url, portal, 'lib/ajax/service.php')) {
      return false;
    }
  } catch {
    return false;
  }
  const raw = request.postData();
  if (!raw || raw.length > 32_768) return false;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 5) return false;
    return parsed.every((entry) => (
      typeof entry === 'object'
      && entry !== null
      && !Array.isArray(entry)
      && Object.hasOwn(entry, 'methodname')
      && typeof (entry as { methodname?: unknown }).methodname === 'string'
      && READONLY_MOODLE_AJAX_METHODS.has((entry as { methodname: string }).methodname)
    ));
  } catch {
    return false;
  }
}

export async function secureContext(
  context: BrowserContext,
  portal: string,
  readOnly: boolean,
  options: { blockHeavyAssets?: boolean } = {},
) {
  context.setDefaultTimeout(12_000);
  context.setDefaultNavigationTimeout(25_000);
  await context.route('**/*', async (route) => {
    const request = route.request();
    if (request.isNavigationRequest() && !validatePortalLink(request.url(), portal, readOnly)) return route.abort();
    if (readOnly && options.blockHeavyAssets && ['image', 'media', 'font'].includes(request.resourceType())) {
      return route.abort();
    }
    if (readOnly && !['GET', 'HEAD'].includes(request.method()) && !isAllowedReadOnlyMoodleAjax(request, portal)) {
      return route.abort();
    }
    await route.fallback();
  });
}
