// Alert conditions, wording, episode burst merging and admission to delivery.

import { createHash, randomBytes } from 'node:crypto';
import { ALERT_BURST_TTL_MS, MAX_ALERT_BURST_ITEMS } from './schema.js';

const PLACEHOLDER = /\{([A-Za-z][A-Za-z0-9]{0,31})\}/g;
const BURST_PLACEHOLDER = /\{(?:count|episodes|releases)\}/;
const PACK_COUNT = /\((\d+) episodes\)$/;
const ALERT_DETAIL_CATEGORY = 'qm.alert.detail';

function field(fields, name) {
  return Object.hasOwn(fields, name) && typeof fields[name] === 'string' ? fields[name] : '';
}

export function renderTemplate(template, fields) {
  return template.replace(PLACEHOLDER, (_match, name) => field(fields, name))
    .split('\n').map((line) => line.replace(/[ \t]+/g, ' ').trim()).join('\n').replace(/^\n+|\n+$/g, '');
}

export function clip(text, max) {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

export function matchesCondition(condition, fields) {
  const actual = field(fields, condition.field).trim();
  const expected = condition.value.trim();
  const a = actual.toLowerCase();
  const b = expected.toLowerCase();
  switch (condition.op) {
    case 'is': return a === b;
    case 'isNot': return a !== b;
    case 'contains': return a.includes(b);
    case 'notContains': return !a.includes(b);
    case 'atLeast':
    case 'atMost': {
      if (!/^-?\d+(\.\d+)?$/.test(actual) || !/^-?\d+(\.\d+)?$/.test(expected)) return false;
      return condition.op === 'atLeast' ? Number(actual) >= Number(expected) : Number(actual) <= Number(expected);
    }
    default: return false;
  }
}

function packCountOf(fields) {
  const count = Number(PACK_COUNT.exec(field(fields, 'name'))?.[1] || 0);
  return Number.isSafeInteger(count) && count > 1 ? count : 1;
}

function singleEventFields(fields) {
  const release = field(fields, 'release').trim();
  const name = field(fields, 'name').trim();
  const bullet = release ? `• ${release}` : name ? `• ${name}` : '';
  return {
    ...fields,
    count: String(packCountOf(fields)),
    episodes: field(fields, 'episode').trim(),
    releases: bullet,
  };
}

function seriesBurstKey(source, parsed) {
  if (source.kind !== 'sonarr' || (parsed.event !== 'grab' && parsed.event !== 'download')) return null;
  const target = parsed.data?.target;
  const id = target?.service === 'sonarr' && Number.isSafeInteger(target.id) && target.id > 0 ? String(target.id) : '';
  const series = field(parsed.fields || {}, 'series').trim().toLowerCase();
  const token = (id || series).slice(0, 80);
  return token ? `${source.id}:${parsed.event}:${token}` : null;
}

function recordBurst(bursts, burstKey, parsed, now) {
  const fields = parsed.fields || {};
  const episode = field(fields, 'episode').trim().slice(0, 32);
  const release = field(fields, 'release').trim().slice(0, 300);
  const name = (field(fields, 'name').trim() || field(fields, 'series').trim() || 'Episode').slice(0, 200);
  const key = (episode || release || name).slice(0, 200);
  const count = Math.min(500, packCountOf(fields));
  const current = Object.hasOwn(bursts, burstKey) ? bursts[burstKey] : null;
  const active = current && Array.isArray(current.items) && now - current.at < ALERT_BURST_TTL_MS
    ? current.items.filter((entry) => entry.key !== key)
    : [];
  const items = [...active, { key, count, episode, release, name }].slice(-MAX_ALERT_BURST_ITEMS);
  bursts[burstKey] = { at: now, items };
  const totalCount = items.reduce((sum, entry) => sum + (entry.count || 1), 0);
  const episodes = items.map((entry) => entry.episode).filter(Boolean).join(', ');
  const releases = items.map((entry) => `• ${entry.release || entry.name}`).join('\n');
  const collapseId = `qm-${createHash('sha256').update(burstKey).digest('base64url').slice(0, 32)}`;
  return {
    totalCount,
    collapseId,
    fields: { ...fields, count: String(totalCount), episodes, releases },
  };
}

function mergedTarget(target) {
  if (!target || target.service !== 'sonarr') return undefined;
  const next = { service: 'sonarr', id: target.id };
  if (Number.isSafeInteger(target.tvdbId) && target.tvdbId > 0) next.tvdbId = target.tvdbId;
  return next;
}

export function evaluateAlert(source, parsed, { now, throttle, bursts, hasDevices }) {
  const rule = Object.hasOwn(source.events, parsed.event) ? source.events[parsed.event] : null;
  if (!rule || !rule.on) return { record: null, send: false };
  const record = {
    id: `al_${randomBytes(12).toString('base64url')}`, at: now, sourceId: source.id, event: parsed.event,
    title: clip(parsed.title, 120), body: clip(parsed.body, 1000), outcome: 'failed',
  };
  if (!rule.when.every((condition) => matchesCondition(condition, parsed.fields))) {
    record.outcome = 'filtered';
    return { record, send: false };
  }
  const key = `${source.id}:${parsed.event}`;
  if (rule.throttleMinutes > 0 && Object.hasOwn(throttle, key) && now - throttle[key] < rule.throttleMinutes * 60_000) {
    record.outcome = 'throttled';
    return { record, send: false };
  }
  throttle[key] = now;

  const burstKey = rule.mergeEpisodes === true && bursts ? seriesBurstKey(source, parsed) : null;
  const burst = burstKey ? recordBurst(bursts, burstKey, parsed, now) : null;
  const effectiveFields = burst ? burst.fields : singleEventFields(parsed.fields || {});
  const customLongPress = rule.longPressBody ? clip(renderTemplate(rule.longPressBody, effectiveFields), 1000) : '';
  let delivery;

  if (burst && burst.totalCount > 1) {
    const verb = parsed.event === 'grab' ? 'grabbed' : 'downloaded';
    const seriesTitle = field(effectiveFields, 'series').trim() || parsed.title;
    const countLine = `${burst.totalCount} episodes ${verb}`;
    const explicitBurstTemplate = BURST_PLACEHOLDER.test(rule.title || '') || BURST_PLACEHOLDER.test(rule.body || '');
    const expanded = customLongPress || clip(effectiveFields.releases || parsed.body, 1000);
    if (explicitBurstTemplate) {
      const title = clip((rule.title ? renderTemplate(rule.title, effectiveFields) : '') || seriesTitle, 120);
      const compact = clip((rule.body ? renderTemplate(rule.body, effectiveFields) : '') || `${seriesTitle} (${countLine})`, 1000);
      record.title = title;
      record.body = customLongPress ? expanded : compact;
      delivery = {
        collapseId: burst.collapseId,
        categoryId: ALERT_DETAIL_CATEGORY,
        ...(customLongPress ? { subtitle: clip(compact.replace(/\s+/g, ' '), 120), body: expanded } : {}),
        ...(mergedTarget(parsed.data?.target) ? { target: mergedTarget(parsed.data.target) } : {}),
      };
    } else {
      const customTitle = rule.title ? clip(renderTemplate(rule.title, effectiveFields), 120) : '';
      const pushTitle = customTitle || clip(seriesTitle, 120);
      const subtitle = customTitle && customTitle !== seriesTitle
        ? clip(`${seriesTitle} (${countLine})`, 120)
        : clip(countLine, 120);
      record.title = clip(`${seriesTitle} (${countLine})`, 120);
      record.body = expanded;
      delivery = {
        title: pushTitle,
        subtitle,
        body: expanded,
        collapseId: burst.collapseId,
        categoryId: ALERT_DETAIL_CATEGORY,
        ...(mergedTarget(parsed.data?.target) ? { target: mergedTarget(parsed.data.target) } : {}),
      };
    }
  } else {
    record.title = clip((rule.title ? renderTemplate(rule.title, effectiveFields) : '') || parsed.title, 120);
    const standardBody = clip((rule.body ? renderTemplate(rule.body, effectiveFields) : '') || parsed.body, 1000);
    record.body = standardBody;
    if (customLongPress) {
      delivery = {
        subtitle: clip(standardBody.replace(/\s+/g, ' '), 120),
        body: customLongPress,
        categoryId: ALERT_DETAIL_CATEGORY,
        ...(burst ? { collapseId: burst.collapseId } : {}),
      };
    } else if (burst) {
      delivery = { collapseId: burst.collapseId, categoryId: ALERT_DETAIL_CATEGORY };
    }
  }

  if (rule.historyOnly) {
    record.outcome = 'historyOnly';
    return { record, send: false };
  }
  if (!hasDevices) {
    record.outcome = 'noDevices';
    return { record, send: false };
  }
  return delivery ? { record, send: true, delivery } : { record, send: true };
}
