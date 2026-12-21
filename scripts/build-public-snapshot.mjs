import fs from 'node:fs';
import path from 'node:path';

// Default output langsung ke root repo (feed/latest.json & meta/version.json)
// selaras dengan struktur GitHub Pages timbersuara/satusuara.
const OUT_DIR = path.resolve(process.cwd(), process.env.SNAPSHOT_OUT_DIR || '.');
const META_PATH = path.join(OUT_DIR, 'meta', 'version.json');
const FEED_PATH = path.join(OUT_DIR, 'feed', 'latest.json');
const SOURCES_PATH = path.join(OUT_DIR, 'feed', 'sources.json');

const SUPABASE_URL = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
// Hanya gunakan anon/publishable key read-only; JANGAN gunakan service_role di GitHub Actions.
const SUPABASE_PUBLISHABLE_KEY = (
  process.env.SUPABASE_PUBLISHABLE_KEY ||
  process.env.SUPABASE_ANON_KEY ||
  ''
).trim();
const PUBLIC_RSS_SOURCES_JSON = (process.env.PUBLIC_RSS_SOURCES_JSON || '').trim();
const REFRESH_SCOPE = (process.env.REFRESH_SCOPE || 'all').trim().toLowerCase();
const MAX_FEED_ITEMS = 150;
const FETCH_TIMEOUT_MS = 12_000;

// Fallback URL RSS publik (hanya domain publik, tanpa secret) bila variable/anon Supabase belum diset di GitHub Actions.
const DEFAULT_PUBLIC_RSS_SOURCES = Object.freeze([
  {
    id: 'rss-bersuara-pusat',
    label: 'Bersuara.co.id (Utama)',
    url: 'https://www.bersuara.co.id/feeds/posts/default?alt=json',
    category: '',
    is_active: true,
  },
  {
    id: 'rss-bersuara-jabar',
    label: 'Jabar Bersuara',
    url: 'https://jabar.bersuara.co.id/feeds/posts/default?alt=json',
    category: 'Peristiwa Daerah',
    is_active: true,
  },
]);

// Allowlist field eksplisit: hanya metadata berita & versi publik yang boleh keluar ke GitHub Pages.
const ALLOWED_FEED_ITEM_KEYS = Object.freeze([
  'id',
  'judul',
  'kategori',
  'ringkasan',
  'gambarUrl',
  'penulisNama',
  'channelKey',
  'channelLabel',
  'bloggerPostId',
  'bloggerPostUrl',
  'rssBlogId',
  'rssPostId',
  'rssSourceUrl',
  'rssFeedTitle',
  'rssEntryKey',
  'createdAt',
  'updatedAt',
  'labels',
]);

const ALLOWED_META_KEYS = Object.freeze([
  'schemaVersion',
  'updatedAt',
  'webVersion',
  'apkVersion',
  'apkVersionCode',
  'apkAssetName',
  'apkAvailable',
  'apkDownloadUrl',
  'minSupportedWebVersion',
  'releaseNotes',
  'snapshotRevision',
  'source',
]);

// Pertahanan berlapis: blokir field sensitif apa pun bila tidak sengaja terselip.
const FORBIDDEN_PRIVATE_KEY_RE =
  /(nik|ktp|alamat|email|wa|whatsapp|telepon|phone|hp|saldo|balance|mutasi|transaction|topup|iuran|dues|no_?kta|nomor_?st|nomor_?sk|uid|token|password|secret|private)/i;

function pickAllowedFields(raw, allowedKeys) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const key of allowedKeys) {
    if (FORBIDDEN_PRIVATE_KEY_RE.test(key)) continue;
    const value = raw[key];
    if (value === undefined || value === null || value === '') continue;
    if (Array.isArray(value)) {
      const cleaned = value
        .map((v) => String(v || '').trim())
        .filter(Boolean)
        .slice(0, 8);
      if (cleaned.length > 0) out[key] = cleaned;
    } else if (typeof value === 'string') {
      out[key] = value.trim();
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      out[key] = value;
    }
  }
  return out;
}

function stripHtml(raw = '') {
  return String(raw)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function truncate(text, max = 260) {
  const clean = String(text || '').trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1).trimEnd()}…`;
}

function sanitizeHttpUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!/^https?:\/\//i.test(trimmed)) return '';
  return trimmed;
}

function extractFirstImageUrl(entry, html) {
  const thumb = entry?.media$thumbnail?.url;
  if (typeof thumb === 'string' && /^https?:\/\//i.test(thumb)) {
    return thumb.replace(/\/s72(-c)?\//, '/s640/');
  }
  const match = String(html || '').match(/<img[^>]+src=["'](https?:\/\/[^"']+)["']/i);
  return match?.[1] || '';
}

function ensureAltJsonUrl(rawUrl) {
  const trimmed = sanitizeHttpUrl(rawUrl);
  if (!trimmed) return '';
  if (/[?&]alt=json\b/i.test(trimmed)) return trimmed;
  if (/\/feeds\/posts\//i.test(trimmed)) {
    return `${trimmed}${trimmed.includes('?') ? '&' : '?'}alt=json&max-results=30`;
  }
  return trimmed;
}

async function fetchJsonWithTimeout(url, headers = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { headers, signal: controller.signal });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} untuk ${url}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function normalizeSourceList(rows) {
  return rows
    .filter((s) => {
      if (!s || typeof s !== 'object') return false;
      if (s.isActive === false || s.is_active === false) return false;
      return true;
    })
    .map((s) => ({
      id: String(s.id || '').trim(),
      label: String(s.label || 'Bersuara').trim(),
      url: sanitizeHttpUrl(s.url),
      category: String(s.category || '').trim(),
    }))
    .filter((s) => Boolean(s.url));
}

async function fetchActiveRssSources() {
  // 1. Sumber statis utama di GitHub: feed/sources.json (tanpa ketergantungan Supabase)
  try {
    if (fs.existsSync(SOURCES_PATH)) {
      const rawText = fs.readFileSync(SOURCES_PATH, 'utf8');
      const parsed = JSON.parse(rawText);
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.sources)
          ? parsed.sources
          : [];
      const normalized = normalizeSourceList(list);
      if (normalized.length > 0) {
        console.log(`[snapshot] Memuat ${normalized.length} sumber RSS aktif dari feed/sources.json.`);
        return normalized;
      }
    }
  } catch (err) {
    console.warn(
      '[snapshot] Gagal membaca feed/sources.json lokal:',
      err instanceof Error ? err.message : String(err)
    );
  }

  // 2. Opsi override via Repository Variable PUBLIC_RSS_SOURCES_JSON
  if (PUBLIC_RSS_SOURCES_JSON) {
    try {
      const parsed = JSON.parse(PUBLIC_RSS_SOURCES_JSON);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return normalizeSourceList(parsed);
      }
    } catch (err) {
      console.warn(
        '[snapshot] PUBLIC_RSS_SOURCES_JSON tidak valid:',
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  // 3. Fallback opsional bila feed/sources.json belum ada dan env Supabase read-only tersedia
  if (SUPABASE_URL && SUPABASE_PUBLISHABLE_KEY) {
    try {
      const endpoint =
        `${SUPABASE_URL}/rest/v1/rss_feed_sources` +
        `?select=id,label,url,category,is_active&is_active=eq.true&order=label.asc&limit=200`;
      const rows = await fetchJsonWithTimeout(endpoint, {
        apikey: SUPABASE_PUBLISHABLE_KEY,
        Authorization: `Bearer ${SUPABASE_PUBLISHABLE_KEY}`,
        Accept: 'application/json',
      });
      const normalized = Array.isArray(rows) ? normalizeSourceList(rows) : [];
      if (normalized.length > 0) {
        return normalized;
      }
    } catch (err) {
      console.warn(
        '[snapshot] Gagal membaca rss_feed_sources via Supabase read-only, pakai fallback RSS publik bawaan:',
        err instanceof Error ? err.message : String(err)
      );
    }
  } else {
    console.info(
      '[snapshot] feed/sources.json belum ada; memakai daftar RSS publik bawaan.'
    );
  }

  return normalizeSourceList([...DEFAULT_PUBLIC_RSS_SOURCES]);
}

function isOpaqueGeneratedChannelId(raw = '') {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return true;
  const normalized = trimmed.replace(/\s+/g, '-').toLowerCase();
  return (
    /^rss[-_]/i.test(normalized) ||
    /^cdn[-_]/i.test(normalized) ||
    /^custom-blog-\d+$/i.test(normalized) ||
    /^(?:blog|ch|channel)[-_]?\d{4,}$/i.test(normalized) ||
    /^\d{5,}$/.test(normalized)
  );
}

function capitalizeChannelSlug(slug = '') {
  return String(slug || '')
    .replace(/[-_]+/g, ' ')
    .trim()
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function extractHostAndSubdomain(rawUrl = '') {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return { host: '', subdomain: '' };
  try {
    const parsed = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    const host = parsed.hostname.toLowerCase();
    if (!host) return { host: '', subdomain: '' };
    if (host === 'bersuara.co.id' || host === 'www.bersuara.co.id') {
      return { host, subdomain: 'www' };
    }
    if (host.endsWith('.bersuara.co.id')) {
      return { host, subdomain: host.slice(0, -'.bersuara.co.id'.length) };
    }
    if (host.endsWith('.blogspot.com')) {
      return { host, subdomain: host.slice(0, -'.blogspot.com'.length) };
    }
    const cleanHost = host.replace(/^www\./, '');
    return { host, subdomain: cleanHost.split('.')[0] || cleanHost };
  } catch {
    return { host: '', subdomain: '' };
  }
}

function normalizeFeedChannelLabel(rawLabel = '', fallbackUrl = '') {
  const trimmed = String(rawLabel || '').trim();
  if (trimmed && !isOpaqueGeneratedChannelId(trimmed)) {
    const looksLikeHostOrUrl =
      /^https?:\/\//i.test(trimmed) ||
      /^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?(?:\/.*)?$/i.test(trimmed);
    if (looksLikeHostOrUrl) {
      const { host, subdomain } = extractHostAndSubdomain(trimmed);
      if (host === 'bersuara.co.id' || host === 'www.bersuara.co.id') {
        return 'Bersuara.co.id';
      }
      if (host.endsWith('.bersuara.co.id') && subdomain && subdomain !== 'www') {
        return capitalizeChannelSlug(subdomain);
      }
      if (host.endsWith('.blogspot.com') && subdomain) {
        return capitalizeChannelSlug(subdomain);
      }
      if (host) {
        return host.replace(/^www\./, '');
      }
    }
    return trimmed;
  }

  const { host, subdomain } = extractHostAndSubdomain(fallbackUrl);
  if (host === 'bersuara.co.id' || host === 'www.bersuara.co.id') {
    return 'Bersuara.co.id';
  }
  if (subdomain && subdomain !== 'www') {
    return capitalizeChannelSlug(subdomain);
  }
  return host ? host.replace(/^www\./, '') : 'Bersuara.co.id';
}

function resolveSemanticChannelKey(source, altLink = '') {
  const { subdomain } = extractHostAndSubdomain(altLink || source?.url || '');
  if (subdomain) {
    return subdomain.toLowerCase();
  }
  const sourceId = String(source?.id || '').trim();
  if (sourceId && !isOpaqueGeneratedChannelId(sourceId)) {
    return sourceId.toLowerCase();
  }
  const normalizedLabel = normalizeFeedChannelLabel(source?.label || '', altLink || source?.url || '');
  const slug = normalizedLabel
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'www';
}

function normalizeBloggerEntries(source, json) {
  const feed = json?.feed;
  const entries = Array.isArray(feed?.entry) ? feed.entry : [];
  const rawFeedTitle = String(feed?.title?.$t || '').trim();

  return entries
    .map((entry) => {
      const links = Array.isArray(entry?.link) ? entry.link : [];
      const altLink = sanitizeHttpUrl(
        links.find((l) => l?.rel === 'alternate' && l?.href)?.href || ''
      );
      const rawId = String(entry?.id?.$t || altLink || '').trim();
      if (!rawId) return null;

      const postIdMatch = rawId.match(/post-(\d+)/i);
      const blogIdMatch = rawId.match(/blog-(\d+)/i);
      const judul = stripHtml(entry?.title?.$t || '') || 'Berita Bersuara';
      const rawHtml = String(entry?.content?.$t || entry?.summary?.$t || '');
      const plainText = stripHtml(rawHtml);
      const labels = Array.isArray(entry?.category)
        ? entry.category.map((c) => String(c?.term || '').trim()).filter(Boolean)
        : [];
      const kategori = labels[0] || String(source.category || 'Berita Terkini').trim();
      const published = String(entry?.published?.$t || entry?.updated?.$t || new Date().toISOString());
      const updated = String(entry?.updated?.$t || published);
      const penulisNama =
        String(entry?.author?.[0]?.name?.$t || '').trim() || 'Redaksi Bersuara';
      const gambarUrl = sanitizeHttpUrl(extractFirstImageUrl(entry, rawHtml));
      const referenceUrl = altLink || sanitizeHttpUrl(source.url);
      const channelKey = resolveSemanticChannelKey(source, referenceUrl);
      const { subdomain } = extractHostAndSubdomain(referenceUrl);
      const cleanSourceLabel = normalizeFeedChannelLabel(source.label, referenceUrl);
      const cleanFeedTitle = normalizeFeedChannelLabel(rawFeedTitle, referenceUrl);
      const isGenericMainTitle =
        !cleanFeedTitle ||
        /^bersuara\.co\.id$/i.test(cleanFeedTitle) ||
        /^www\.bersuara\.co\.id$/i.test(cleanFeedTitle);
      const channelLabel =
        cleanSourceLabel && !/^bersuara$/i.test(cleanSourceLabel)
          ? cleanSourceLabel
          : subdomain && subdomain !== 'www' && isGenericMainTitle
            ? capitalizeChannelSlug(subdomain)
            : cleanFeedTitle;
      const feedTitle = cleanFeedTitle || channelLabel;

      const candidate = {
        id: rawId,
        judul,
        kategori,
        ringkasan: truncate(plainText, 260),
        gambarUrl,
        penulisNama,
        channelKey,
        channelLabel,
        bloggerPostId: postIdMatch?.[1] || '',
        bloggerPostUrl: altLink,
        rssBlogId: blogIdMatch?.[1] || '',
        rssPostId: postIdMatch?.[1] || '',
        rssSourceUrl: sanitizeHttpUrl(source.url),
        rssFeedTitle: feedTitle,
        rssEntryKey: `${channelKey || 'rss'}:${postIdMatch?.[1] || altLink || rawId}`,
        createdAt: published,
        updatedAt: updated,
        labels,
      };

      return pickAllowedFields(candidate, ALLOWED_FEED_ITEM_KEYS);
    })
    .filter((item) => item && item.id && item.judul);
}

async function buildFeedSnapshot() {
  const sources = await fetchActiveRssSources();
  if (sources.length === 0) {
    console.warn('[snapshot] Tidak ada sumber RSS aktif yang terbaca; pertahankan feed/latest.json lama.');
    return false;
  }

  const seen = new Set();
  const collected = [];

  for (const source of sources) {
    const feedUrl = ensureAltJsonUrl(source.url);
    if (!feedUrl) continue;
    try {
      const json = await fetchJsonWithTimeout(feedUrl, { Accept: 'application/json' });
      const items = normalizeBloggerEntries(source, json);
      for (const item of items) {
        const dedupeKey = item.bloggerPostUrl || item.rssEntryKey || item.id;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        collected.push(item);
      }
      console.log(`[snapshot] OK ${source.label}: ${items.length} artikel`);
    } catch (err) {
      console.warn(
        `[snapshot] Lewati ${source.label}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  if (collected.length === 0) {
    console.warn('[snapshot] Semua fetch RSS kosong; pertahankan feed/latest.json lama.');
    return false;
  }

  collected.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const trimmedItems = collected.slice(0, MAX_FEED_ITEMS);

  const payload = {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    source: 'github-pages-snapshot',
    totalItems: trimmedItems.length,
    items: trimmedItems,
  };

  fs.mkdirSync(path.dirname(FEED_PATH), { recursive: true });
  fs.writeFileSync(FEED_PATH, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`[snapshot] Menulis ${FEED_PATH} (${trimmedItems.length} artikel).`);
  return true;
}

function readExistingMeta() {
  try {
    if (!fs.existsSync(META_PATH)) return {};
    const parsed = JSON.parse(fs.readFileSync(META_PATH, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeMetaSnapshot() {
  fs.mkdirSync(path.dirname(META_PATH), { recursive: true });
  const prev = readExistingMeta();
  const nowIso = new Date().toISOString();
  const next = pickAllowedFields(
    {
      schemaVersion: 1,
      updatedAt: nowIso,
      webVersion: prev.webVersion || '1.4.0',
      apkVersion: prev.apkVersion || prev.webVersion || '1.4.0',
      apkVersionCode: prev.apkVersionCode ?? 140,
      apkAssetName: prev.apkAssetName || 'dasbor-bersuara-v1.4.0.apk',
      apkAvailable: prev.apkAvailable ?? true,
      apkDownloadUrl: sanitizeHttpUrl(
        prev.apkDownloadUrl || 'https://img.bersuara.my.id/dasbor-bersuara-v1.4.0.apk'
      ),
      minSupportedWebVersion: prev.minSupportedWebVersion || '1.0.0',
      releaseNotes: Array.isArray(prev.releaseNotes) ? prev.releaseNotes : undefined,
      snapshotRevision: nowIso.replace(/[-:TZ.]/g, '').slice(0, 14),
      source: 'github-meta',
    },
    ALLOWED_META_KEYS
  );
  fs.writeFileSync(META_PATH, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  console.log(`[snapshot] Menulis ${META_PATH}`);
}

async function main() {
  const shouldBuildFeed =
    REFRESH_SCOPE === 'all' || REFRESH_SCOPE === 'feed' || REFRESH_SCOPE === 'articles';
  const feedUpdated = shouldBuildFeed ? await buildFeedSnapshot() : false;
  const existingMeta = readExistingMeta();
  const metaNeedsUpgrade = !existingMeta.webVersion || !existingMeta.apkVersion;
  if (feedUpdated || REFRESH_SCOPE === 'meta' || metaNeedsUpgrade) {
    writeMetaSnapshot();
  } else {
    console.log('[snapshot] Tidak ada pembaruan feed baru; meta/version.json dipertahankan.');
  }
}

main().catch((err) => {
  console.error('[snapshot] Gagal membangun snapshot publik:', err);
  process.exitCode = 1;
});
