'use strict';
// Compact execution facts shared by recollection and dashboard notes. No raw tool payloads.
function facts(rows = []) {
  return rows
    .filter((r) => r.name !== 'describe_tools' && r.tool !== 'describe_tools')
    .map((r) => {
      let result = r.result;
      try {
        if (typeof result === 'string') {
          result = JSON.parse(result);
        }
      } catch {
        result = null;
      }
      const file = result?.file;
      return {
        tool: r.name || r.tool,
        status: r.status,
        at: r.created || null,
        ...(result?.status ? { outcome: result.status } : {}),
        ...(file ? { file: { id: file.id, name: file.name, mime: file.mime } } : {}),
        ...(result?.generationStatus ? { generationStatus: result.generationStatus } : {}),
        ...(result?.state
          ? {
              state: {
                mode: result.state.mode,
                energy: result.state.energy,
                lastDecision: result.state.lastDecision,
              },
            }
          : {}),
        ...(result?.error ? { error: String(result.error).slice(0, 160) } : {}),
      };
    });
}
module.exports = { facts };
