'use strict';
const GENERATED = new Set([
  'text_write',
  'text_edit',
  'project_patch',
  'document_create',
  'document_edit',
  'document_export',
  'draw_image',
  'generate_video',
  'video_status',
  'edit_animation',
  'animation_status',
  'video_trim',
  'video_concat',
  'video_to_gif',
  'gif_to_video',
  'media_transcode',
]);
const DOCUMENTS = new Set([
  'text_write',
  'text_edit',
  'project_patch',
  'document_create',
  'document_edit',
  'document_export',
  'generate_video',
  'video_status',
  'edit_animation',
  'animation_status',
  'video_trim',
  'video_concat',
  'video_to_gif',
  'gif_to_video',
]);
function required(input, plan) {
  input = String(input || '') + '\n' + String(plan?.goal || '');
  if (
    plan?.allowArtifacts === true &&
    /(?:修复|修好|修改|fix|repair).{0,60}(?:bug|项目|代码|project)|(?:bug|项目|代码|project).{0,60}(?:修复|修好|修改|fix|repair)/isu.test(
      input
    )
  ) {
    return true;
  }
  return (
    plan?.allowArtifacts !== false &&
    /(?:生成|制作|整理成|总结成|修改成|导出|排版|做成|转换成).{0,600}(?:文档|课件|PPT|PowerPoint|Word|Excel|PDF|HTML|网页|表格|演示文稿|文件|视频|GIF)|(?:文档|课件|PPT|PowerPoint|Word|Excel|PDF|HTML|网页|表格|演示文稿|视频|GIF).{0,24}(?:重新)?(?:排版|修改|导出|制作|生成|做一下|整理成)/isu.test(
      input
    )
  );
}
function create(input, plan) {
  const files = new Map();
  let repairs = 0;
  let projectArtifacts = [];
  return {
    record(call, result) {
      let v = result;
      if (typeof v === 'string') {
        try {
          v = JSON.parse(v);
        } catch {
          return;
        }
      }
      if (v?.ok === false || v?.error || v?.status === 'unknown') {
        return;
      }
      if (call.name === 'project_patch') {
        projectArtifacts = [];
        for (const f of [v.file, v.patch]) {
          if (typeof f?.id === 'string') {
            files.set(f.id, 'ready');
            projectArtifacts.push(f.id);
          }
        }
      }
      const file = v?.file || v;
      if (DOCUMENTS.has(call.name) && typeof file?.id === 'string') {
        files.set(file.id, 'ready');
      }
      if (
        call.name === 'send_file' &&
        (v?.ok === true || v?.status === 'sent') &&
        files.has(String(call.args[0]))
      ) {
        files.set(String(call.args[0]), 'delivered');
      }
    },
    instruction() {
      if (
        !required(input, plan) ||
        (projectArtifacts.length
          ? projectArtifacts.every((id) => files.get(id) === 'delivered')
          : [...files.values()].includes('delivered'))
      ) {
        return null;
      }
      if (repairs++ >= 2) {
        throw Error('CHAT_WORK_NOT_COMPLETED');
      }
      return files.size
        ? require('../prompt/templates.cjs').render('tools/artifact-delivery.txt') +
            JSON.stringify(
              [...files]
                .filter(
                  ([id, state]) =>
                    state !== 'delivered' &&
                    (!projectArtifacts.length || projectArtifacts.includes(id))
                )
                .map(([id]) => id)
            )
        : require('../prompt/templates.cjs').render('tools/artifact-required.txt');
    },
    get files() {
      return Object.fromEntries(files);
    },
  };
}
module.exports = { GENERATED, DOCUMENTS, required, create };
