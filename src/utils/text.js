/**
 * 模拟真人网络群聊的自然分句与口语化清洗算法
 *
 * 核心设计准则：
 * 1. 玩家说话不会用句号/逗号作结，分段发送时代替了标点符号；
 * 2. 强终止标点（句号、感叹号、问号、分号、换行）作为完整语义结束点（必须先避开成对引号/括号内部），分拆为独立气泡；
 * 3. 逗号（，,）属于单句内部的正常语流，句子内部的逗号完全保留，绝不在逗号处硬拆；
 * 4. 每个独立气泡末尾的死板标点（如末尾逗号、句号、分号）自动清理脱落，保留情感符号（！、？、~、颜文字）。
 */

function cleanTrailingPunctuation(str) {
  if (!str) {
    return '';
  }
  // 去掉气泡末尾多余的逗号、句号、分号，但保留~、！、？、表情等有感情倾向的符号
  return str.replace(/[，,。；;]+$/g, '').trim();
}

function splitTopLevelByBoundary(text, boundaryCharRegex, keepBoundaryOnPrev = true) {
  const out = [];
  let cur = '';
  let inStraightDouble = false;
  let curlyDoubleDepth = 0;
  let cornerQuoteDepth = 0;
  let bookQuoteDepth = 0;
  let parenDepth = 0;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\n') {
      inStraightDouble = false;
      curlyDoubleDepth = 0;
      cornerQuoteDepth = 0;
      bookQuoteDepth = 0;
      parenDepth = 0;
      if (cur.trim()) {
        out.push(cur);
      }
      cur = '';
      continue;
    }
    if (ch === '"') {
      inStraightDouble = !inStraightDouble;
    } else if (ch === '“') {
      curlyDoubleDepth++;
    } else if (ch === '”' && curlyDoubleDepth > 0) {
      curlyDoubleDepth--;
    } else if (ch === '「' || ch === '『') {
      cornerQuoteDepth++;
    } else if ((ch === '」' || ch === '』') && cornerQuoteDepth > 0) {
      cornerQuoteDepth--;
    } else if (ch === '《' || ch === '【') {
      bookQuoteDepth++;
    } else if ((ch === '》' || ch === '】') && bookQuoteDepth > 0) {
      bookQuoteDepth--;
    } else if (ch === '(' || ch === '（') {
      parenDepth++;
    } else if ((ch === ')' || ch === '）') && parenDepth > 0) {
      parenDepth--;
    }

    const isInsideProtected =
      inStraightDouble ||
      curlyDoubleDepth > 0 ||
      cornerQuoteDepth > 0 ||
      bookQuoteDepth > 0 ||
      parenDepth > 0;
    if (!isInsideProtected && boundaryCharRegex.test(ch)) {
      let puncRun = ch;
      while (i + 1 < text.length && boundaryCharRegex.test(text[i + 1])) {
        puncRun += text[++i];
      }
      if (keepBoundaryOnPrev) {
        const emotionPunc = puncRun.replace(/[。；;\n]+/g, '').trim();
        cur += emotionPunc;
      }
      if (cur.trim()) {
        out.push(cleanTrailingPunctuation(cur));
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) {
    out.push(cleanTrailingPunctuation(cur));
  }
  return out;
}

function splitIntoNaturalChunks(text, maxLen = 32) {
  if (!text) {
    return [];
  }
  const trimmed = text.trim();
  if (!trimmed) {
    return [];
  }

  // 句子终结符（句号、感叹号、问号、分号、换行）：这是天然拆成下一句话的依据
  // 但必须在顶层（引号/括号外）才作为断句点，绝不在引号内把 `"?` 硬截断！
  const rawSentences = splitTopLevelByBoundary(trimmed, /[。！？!?；;]/, true);

  // 只有在某个句子实在超长（超过 maxLen，比如超过35个字一整段话都没标点）时，才温和在顶层逗号处断句
  const finalChunks = [];
  for (const sentence of rawSentences) {
    if (sentence.length <= maxLen) {
      if (sentence) {
        finalChunks.push(cleanTrailingPunctuation(sentence));
      }
    } else {
      // 句子超长，仅在引号/括号外的逗号处切分，断开后的子句末尾去掉逗号
      const commaClauses = splitTopLevelByBoundary(sentence, /[，,]/, false);
      if (commaClauses.length <= 1) {
        finalChunks.push(cleanTrailingPunctuation(sentence));
        continue;
      }
      const minCommaChunk = Math.min(14, Math.max(8, Math.floor(maxLen * 0.55)));
      let subCur = '';
      for (let j = 0; j < commaClauses.length; j++) {
        const s = commaClauses[j];
        if (!s) {
          continue;
        }
        if (!subCur) {
          subCur = s;
        } else if (subCur.length + 1 + s.length <= maxLen && subCur.length < minCommaChunk) {
          // 当前累积还很短，且合并后不超过 maxLen，把逗号保留在句中作为自然语气
          subCur += '，' + s;
        } else if (subCur.length >= minCommaChunk) {
          // 当前累积已经达到最小分块长度，在逗号处自然分段
          finalChunks.push(cleanTrailingPunctuation(subCur));
          subCur = s;
        } else {
          // 虽然 subCur < minCommaChunk，但加上下一段就超过 maxLen 了：
          // 如果 subCur 太短（<= 5 个字，比如“干啥呀”、“哼”），强行拆出单蹦词太生硬，直接合入！
          if (subCur.length <= 5) {
            subCur += '，' + s;
          } else {
            finalChunks.push(cleanTrailingPunctuation(subCur));
            subCur = s;
          }
        }
      }
      if (subCur.trim()) {
        finalChunks.push(cleanTrailingPunctuation(subCur));
      }
    }
  }

  return finalChunks.map(cleanTrailingPunctuation).filter((c) => Boolean(c && c.trim()));
}

module.exports = {
  splitIntoNaturalChunks,
  cleanTrailingPunctuation,
};
