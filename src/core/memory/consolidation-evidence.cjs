'use strict';
// Keep evidence in the source journal. Catalogs/delivery envelopes are not document content.
const OMIT = new Set(['describe_tools', 'send_message', 'send_emoji']);
function decode(value) {
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch {}
  }
  return value;
}
function batches(rows, limit = 32000) {
  const result = [];
  let batch = [];
  let size = 0;
  const seen = new Set();
  function add(row) {
    const length = JSON.stringify(row).length;
    if (size + length > limit && batch.length) {
      result.push(batch);
      batch = [];
      size = 0;
    }
    batch.push(row);
    size += length;
  }
  for (const receipt of rows) {
    const tool = receipt.tool || receipt.name;
    if (OMIT.has(tool)) {
      continue;
    }
    const value = decode(receipt.result);
    const base = { tool, status: receipt.status };
    let record = { ...base, result: value };
    if (tool === 'archive_read' && value && typeof value === 'object') {
      const content = decode(value.content);
      record = {
        ...base,
        archiveId: value.archiveId,
        member: value.member,
        memberIndex: value.memberIndex,
        ok: value.ok,
        error: value.error,
        content: content?.text ?? content,
      };
    }
    const body = JSON.stringify(record);
    if (seen.has(body)) {
      continue;
    }
    seen.add(body);
    if (body.length <= limit) {
      add(record);
      continue;
    }
    // All fragments survive, with source and ordering; never keep only head/tail.
    const content =
      typeof record.content === 'string'
        ? record.content
        : JSON.stringify(record.result ?? record.content);
    const meta = {
      tool,
      status: receipt.status,
      archiveId: record.archiveId,
      member: record.member,
    };
    const step = Math.floor(limit / 3);
    const parts = Math.ceil(content.length / step);
    for (let offset = 0; offset < content.length; offset += step) {
      add({
        ...meta,
        part: offset / step + 1,
        parts,
        fragment: content.slice(offset, offset + step),
      });
    }
  }
  if (batch.length) {
    result.push(batch);
  }
  return result.length ? result : [[]];
}
function context(rows = []) {
  // Split assistant bubbles must not push the user's intent out of the window.
  const selected = new Set([
    ...rows.filter((r) => r.role === 'user').slice(-8),
    ...rows.filter((r) => r.role === 'assistant').slice(-4),
  ]);
  return rows
    .filter((r) => selected.has(r))
    .map((r) => ({
      role: r.role,
      at: r.at ?? r.created,
      text: String(r.text ?? r.content ?? '').slice(0, 2400),
      files: (r.files || []).map((f) => ({ id: f.id, name: f.name, mime: f.mime })),
    }));
}
module.exports = { batches, context };
