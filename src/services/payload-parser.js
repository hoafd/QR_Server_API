/**
 * QR Payload Parser & Builder
 * Detects and formats: url, wifi, vcard, email, phone, geo, vietqr (EMVCo), and plain text.
 */

function unescapeMeCard(str) {
  if (!str) return '';
  return str.replace(/\\([\\;,:"])/g, '$1');
}

function escapeMeCard(str) {
  if (str == null) return '';
  return String(str).replace(/([\\;,:"])/g, '\\$1');
}

/**
 * Parse EMVCo TLV (Tag-Length-Value) string into a Map<tag, value>.
 * Returns null if malformed.
 */
function parseEmvTlv(str) {
  const tags = new Map();
  let i = 0;
  while (i < str.length) {
    if (i + 4 > str.length) return null;
    const tag = str.slice(i, i + 2);
    const lenStr = str.slice(i + 2, i + 4);
    if (!/^\d{2}$/.test(tag) || !/^\d{2}$/.test(lenStr)) return null;
    const len = Number.parseInt(lenStr, 10);
    const start = i + 4;
    const end = start + len;
    if (end > str.length) return null;
    tags.set(tag, str.slice(start, end));
    i = end;
  }
  return tags;
}

function parseVietQr(trimmed) {
  if (!trimmed.startsWith('000201')) return null;
  const root = parseEmvTlv(trimmed);
  if (!root) return null;

  const tag38 = root.get('38');
  if (!tag38 || !tag38.toUpperCase().includes('A000000727')) return null;

  let bankBin = null;
  let accountNumber = null;
  let serviceCode = null;

  const merchantAccount = parseEmvTlv(tag38);
  if (merchantAccount) {
    serviceCode = merchantAccount.get('02') || null;
    const beneficiary = merchantAccount.get('01');
    if (beneficiary) {
      const benTags = parseEmvTlv(beneficiary);
      if (benTags) {
        bankBin = benTags.get('00') || null;
        accountNumber = benTags.get('01') || null;
      }
    }
  }

  let description = null;
  const tag62 = root.get('62');
  if (tag62) {
    const addTags = parseEmvTlv(tag62);
    if (addTags) {
      description = addTags.get('08') || addTags.get('05') || addTags.get('01') || tag62;
    } else {
      description = tag62;
    }
  }

  const amountRaw = root.get('54') || null;
  const currency = root.get('53') || null;

  return {
    type: 'vietqr',
    amount: amountRaw,
    currency,
    description,
    bankBin,
    accountNumber,
    serviceCode,
    countryCode: root.get('58') || null,
    merchantName: root.get('59') || null,
    merchantCity: root.get('60') || null,
    crc: root.get('63') || null,
  };
}

function parseWifi(trimmed) {
  if (!/^WIFI:/i.test(trimmed)) return null;
  const body = trimmed.slice(5);
  const fields = {};

  let i = 0;
  while (i < body.length) {
    if (body[i] === ';') {
      i += 1;
      continue;
    }
    const colonIdx = body.indexOf(':', i);
    if (colonIdx === -1) break;
    const key = body.slice(i, colonIdx).toUpperCase();
    let val = '';
    let j = colonIdx + 1;
    while (j < body.length) {
      if (body[j] === '\\' && j + 1 < body.length) {
        val += body[j] + body[j + 1];
        j += 2;
      } else if (body[j] === ';') {
        j += 1;
        break;
      } else {
        val += body[j];
        j += 1;
      }
    }
    fields[key] = unescapeMeCard(val);
    i = j;
  }

  const hiddenRaw = (fields.H || '').toLowerCase();
  return {
    type: 'wifi',
    ssid: fields.S ?? '',
    password: fields.P ?? '',
    encryption: fields.T || 'nopass',
    hidden: hiddenRaw === 'true' || hiddenRaw === '1',
  };
}

function parseVCard(trimmed) {
  if (!/^BEGIN:VCARD\b/i.test(trimmed)) return null;

  // Unfold RFC 6350 folded lines (CRLF/LF followed by space or tab)
  const unfolded = trimmed.replace(/\r?\n[ \t]/g, '');
  const lines = unfolded.split(/\r?\n/);

  let fullName = null;
  let name = null;
  let org = null;
  let title = null;
  let url = null;
  let address = null;
  let note = null;
  const phones = [];
  const emails = [];

  for (const line of lines) {
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;
    const rawProp = line.slice(0, colonIdx).trim();
    const value = line.slice(colonIdx + 1).trim();
    const propName = rawProp.split(';')[0].toUpperCase();

    switch (propName) {
      case 'FN':
        fullName = value;
        break;
      case 'N':
        name = value;
        break;
      case 'ORG':
        org = value;
        break;
      case 'TITLE':
        title = value;
        break;
      case 'TEL':
        if (value) phones.push(value);
        break;
      case 'EMAIL':
        if (value) emails.push(value);
        break;
      case 'URL':
        url = value;
        break;
      case 'ADR':
        address = value.replace(/;+/g, ', ').replace(/^,\s*|,\s*$/g, '');
        break;
      case 'NOTE':
        note = value;
        break;
      default:
        break;
    }
  }

  return {
    type: 'vcard',
    fullName,
    name,
    org,
    title,
    phones,
    emails,
    url,
    address,
    note,
  };
}

function parseEmail(trimmed) {
  if (/^mailto:/i.test(trimmed)) {
    const withoutScheme = trimmed.slice(7);
    const qIdx = withoutScheme.indexOf('?');
    const toRaw = qIdx === -1 ? withoutScheme : withoutScheme.slice(0, qIdx);
    const queryRaw = qIdx === -1 ? '' : withoutScheme.slice(qIdx + 1);
    const params = new URLSearchParams(queryRaw);

    let to = toRaw;
    try {
      to = decodeURIComponent(toRaw);
    } catch {
      // keep raw
    }

    return {
      type: 'email',
      to,
      subject: params.get('subject') || '',
      body: params.get('body') || '',
    };
  }

  if (/^MATMSG:/i.test(trimmed)) {
    const body = trimmed.slice(7);
    const fields = {};
    let i = 0;
    while (i < body.length) {
      if (body[i] === ';') {
        i += 1;
        continue;
      }
      const colonIdx = body.indexOf(':', i);
      if (colonIdx === -1) break;
      const key = body.slice(i, colonIdx).toUpperCase();
      let val = '';
      let j = colonIdx + 1;
      while (j < body.length) {
        if (body[j] === '\\' && j + 1 < body.length) {
          val += body[j] + body[j + 1];
          j += 2;
        } else if (body[j] === ';') {
          j += 1;
          break;
        } else {
          val += body[j];
          j += 1;
        }
      }
      fields[key] = unescapeMeCard(val);
      i = j;
    }

    return {
      type: 'email',
      to: fields.TO || '',
      subject: fields.SUB || '',
      body: fields.BODY || '',
    };
  }

  return null;
}

function parsePhone(trimmed) {
  const match = trimmed.match(/^tel:(.+)$/i);
  if (!match) return null;
  return {
    type: 'phone',
    number: match[1].trim(),
  };
}

function parseGeo(trimmed) {
  const match = trimmed.match(
    /^geo:(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)(?:,(-?\d+(?:\.\d+)?))?(?:\?q=(.*))?$/i
  );
  if (!match) return null;

  const lat = Number.parseFloat(match[1]);
  const lng = Number.parseFloat(match[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;

  const result = { type: 'geo', lat, lng };
  if (match[3] !== undefined) {
    const alt = Number.parseFloat(match[3]);
    if (Number.isFinite(alt)) result.alt = alt;
  }
  if (match[4] !== undefined) {
    try {
      result.query = decodeURIComponent(match[4]);
    } catch {
      result.query = match[4];
    }
  }
  return result;
}

function parseUrl(trimmed) {
  if (!/^https?:\/\/\S+$/i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return {
      type: 'url',
      url: trimmed,
      host: parsed.host,
      protocol: parsed.protocol,
    };
  } catch {
    return null;
  }
}

/**
 * Detect and parse structured QR payload from decoded text.
 * @param {string} text
 * @returns {object}
 */
export function parseQrPayload(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return { type: 'text', value: '' };
  }

  const trimmed = text.trim();

  return (
    parseVietQr(trimmed) ||
    parseWifi(trimmed) ||
    parseVCard(trimmed) ||
    parseEmail(trimmed) ||
    parsePhone(trimmed) ||
    parseGeo(trimmed) ||
    parseUrl(trimmed) || {
      type: 'text',
      value: text,
    }
  );
}

/**
 * Format structured QR data into a valid QR string.
 * @param {string} [type='text']
 * @param {object} [payload]
 * @param {string} [fallbackData]
 * @returns {string}
 */
export function buildQrPayload(type = 'text', payload = null, fallbackData = '') {
  const normalizedType = String(type || 'text').trim().toLowerCase();
  const obj = payload && typeof payload === 'object' ? payload : {};
  const fallback = fallbackData != null ? String(fallbackData) : '';

  switch (normalizedType) {
    case 'wifi': {
      const ssid = obj.ssid ?? obj.S ?? fallback;
      if (!ssid) throw new Error('Wi-Fi payload requires "ssid"');
      const password = obj.password ?? obj.P ?? '';
      let encryption = String(obj.encryption ?? obj.auth ?? obj.security ?? obj.T ?? (password ? 'WPA' : 'nopass')).trim();
      if (!password && encryption.toLowerCase() === 'nopass') {
        encryption = 'nopass';
      }
      const hidden = Boolean(obj.hidden ?? obj.H);
      const hiddenPart = hidden ? 'H:true;' : '';
      return `WIFI:T:${escapeMeCard(encryption)};S:${escapeMeCard(ssid)};P:${escapeMeCard(password)};${hiddenPart};`;
    }

    case 'vcard': {
      const fullName = obj.fullName ?? obj.fn ?? obj.name ?? fallback;
      const firstName = obj.firstName ?? '';
      const lastName = obj.lastName ?? '';
      if (!fullName && !firstName && !lastName && !obj.org) {
        throw new Error('vCard payload requires at least "fullName", "name", or "org"');
      }
      const resolvedFn = fullName || `${firstName} ${lastName}`.trim() || obj.org;
      const lines = ['BEGIN:VCARD', 'VERSION:3.0', `FN:${resolvedFn}`];
      if (lastName || firstName) {
        lines.push(`N:${lastName};${firstName};;;`);
      }
      if (obj.org || obj.company) lines.push(`ORG:${obj.org || obj.company}`);
      if (obj.title) lines.push(`TITLE:${obj.title}`);
      if (obj.phone || obj.tel) lines.push(`TEL:${obj.phone || obj.tel}`);
      if (obj.email) lines.push(`EMAIL:${obj.email}`);
      if (obj.url || obj.website) lines.push(`URL:${obj.url || obj.website}`);
      if (obj.address || obj.adr) lines.push(`ADR:;;${obj.address || obj.adr};;;;`);
      if (obj.note) lines.push(`NOTE:${obj.note}`);
      lines.push('END:VCARD');
      return lines.join('\n');
    }

    case 'email': {
      const to = String(obj.to ?? obj.email ?? obj.address ?? fallback).trim();
      if (!to) throw new Error('Email payload requires "to" address');
      if (/^mailto:/i.test(to)) return to;
      const params = new URLSearchParams();
      if (obj.subject) params.set('subject', String(obj.subject));
      if (obj.body) params.set('body', String(obj.body));
      const qs = params.toString();
      return qs ? `mailto:${to}?${qs}` : `mailto:${to}`;
    }

    case 'phone': {
      const rawNumber = String(obj.number ?? obj.phone ?? obj.tel ?? fallback).trim();
      if (!rawNumber) throw new Error('Phone payload requires "number"');
      const cleaned = rawNumber.replace(/^tel:/i, '').trim();
      return `tel:${cleaned}`;
    }

    case 'geo': {
      const lat = Number(obj.lat ?? obj.latitude);
      const lng = Number(obj.lng ?? obj.lon ?? obj.longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        if (/^geo:/i.test(fallback)) return fallback.trim();
        throw new Error('Geo payload requires finite numeric "lat" and "lng"');
      }
      const query = obj.query ?? obj.q;
      const base = `geo:${lat},${lng}`;
      return query ? `${base}?q=${encodeURIComponent(String(query))}` : base;
    }

    case 'url': {
      const urlStr = String(obj.url ?? obj.href ?? fallback).trim();
      if (!urlStr) throw new Error('URL payload requires "url"');
      return urlStr;
    }

    case 'text':
    default: {
      const textVal = String(obj.text ?? obj.value ?? obj.data ?? fallback);
      if (!textVal) throw new Error('QR payload data must not be empty');
      return textVal;
    }
  }
}
