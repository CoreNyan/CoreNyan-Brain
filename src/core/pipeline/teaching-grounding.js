'use strict';
// Narrow deployment-fact check; not a general semantic truth or persona classifier.
function landTeachingConflict(_question, _reply) {
  // FreeCore 已暂时关服休整，不再强制校验本服 Residence 圈地话术（允许小可自然告知服务器暂时关服）
  return '';
}
function needsFullLandProcedure(_question) {
  // FreeCore 已暂时关服休整，不再强迫小可背诵整套圈地步骤教程
  return false;
}
function missingLandProcedure(question, reply) {
  if (!needsFullLandProcedure(question)) {
    return '';
  }
  const text = String(reply || '').replace(/\[(?:\/?SEND|CHANNEL)[^\]]*\]/gi, '');
  const missing = [];
  if (!/箭矢|拿箭|持箭|用箭/u.test(text)) {
    missing.push('ARROW');
  }
  if (!/左键/u.test(text)) {
    missing.push('LEFT_P1');
  }
  if (!/右键/u.test(text) || !/对角/u.test(text)) {
    missing.push('RIGHT_DIAGONAL_P2');
  }
  if (!/\/res\s+check\b/i.test(text)) {
    missing.push('CHECK_COST');
  }
  if (!/\/res\s+create\s+(?:<[^>]+>|\S+)/i.test(text)) {
    missing.push('CREATE_WITH_NAME');
  }
  return missing.length ? `INCOMPLETE_LAND_PROCEDURE:${missing.join(',')}` : '';
}
function landReplyIssue(packets, selectedPacket, reply, groupId) {
  const blocks = [
    ...String(reply || '').matchAll(/\[SEND:([^\]]+)\]([\s\S]*?)(?:\[\/SEND\]|(?=\[SEND:)|$)/gi),
  ];
  const { speaker } = require('./conversation-identity');
  for (const packet of packets) {
    const question = require('../intent/server-help').groundingQuestion(packet);
    if (!needsFullLandProcedure(question)) {
      continue;
    }
    let text = '';
    if (!blocks.length) {
      if (packet === selectedPacket) {
        text = String(reply || '');
      } else {
        continue;
      }
    } else {
      text = blocks
        .filter(([, channel, body]) => {
          if (channel.startsWith('qq_group')) {
            const target = require('../moderation/targets').resolveGroupReplyTarget({
              channel,
              packets,
              selectedPacket,
              groupId,
            })?.packet;
            if (!target) {
              return false;
            }
            if (target === packet) {
              return true;
            }
            // A split thought may ask permission first and the procedure later.
            // Complete steps in this turn's answer to that SAME speaker's land followup suffice.
            // Never borrow another person's answer or an unrelated topic to pass validation.
            return (
              speaker(target).transportKey === speaker(packet).transportKey &&
              packet.serverHelpIntent?.topic === 'land' &&
              (target.serverHelpIntent?.topic === 'land' ||
                (target.serverHelpIntent?.topic === 'worlds' &&
                  /\/res\s+create\b/i.test(body) &&
                  /箭矢|拿箭|持箭|用箭/u.test(body)))
            );
          }
          return (
            packet === selectedPacket && /^(?:qq_private|mc_private|mc_public)(?::|$)/.test(channel)
          );
        })
        .map((m) => m[2])
        .join('\n');
      if (!text && packet !== selectedPacket) {
        continue;
      }
    }
    const issue = missingLandProcedure(question, text);
    if (issue) {
      return issue;
    }
  }
  return '';
}
module.exports = {
  landTeachingConflict,
  needsFullLandProcedure,
  missingLandProcedure,
  landReplyIssue,
};
