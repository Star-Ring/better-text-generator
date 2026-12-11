/**
 * 流式响应分段渲染器
 * 实现 3 种真实流式输出模式：
 * - paragraph：每个段落（双换行）或完整围栏代码块闭合后立即显示
 * - token：收到任意增量文本即实时显示
 * - complete：全部生成完成后一次性显示
 */

/**
 * 根据当前已累积原始文本、是否结束以及显示模式，计算应当呈现的文本
 * @param {string} rawText 已接收的完整流式文本
 * @param {boolean} done 流是否已经结束
 * @param {"paragraph"|"token"|"complete"} mode 流式显示模式
 * @returns {{ visibleText: string, bufferedChars: number, inCodeBlock: boolean }}
 */
export function computeStreamDisplay(rawText, done, mode = "paragraph") {
  const text = typeof rawText === "string" ? rawText : "";
  if (!text) {
    return { visibleText: "", bufferedChars: 0, inCodeBlock: false };
  }
  if (done || mode === "token") {
    return { visibleText: text, bufferedChars: 0, inCodeBlock: false };
  }
  if (mode === "complete") {
    return { visibleText: "", bufferedChars: text.length, inCodeBlock: false };
  }

  // paragraph 模式：扫描行边界，遇到闭合围栏代码块或非代码块内的空行（段落结束）推进安全刷新游标
  let safeEnd = 0;
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let idx = 0;

  while (idx < text.length) {
    const nl = text.indexOf("\n", idx);
    const hasNewline = nl !== -1;
    const lineEnd = hasNewline ? nl : text.length;
    const line = text.slice(idx, lineEnd).replace(/\r$/u, "");
    const nextIdx = hasNewline ? nl + 1 : text.length;

    const trimmedStart = line.trimStart();
    const fenceMatch = /^(`{3,}|~{3,})(.*)$/u.exec(trimmedStart);

    if (!inFence) {
      if (fenceMatch) {
        // 进入围栏代码块前，先刷新其上方已完整结束的内容
        if (idx > safeEnd) safeEnd = idx;
        inFence = true;
        fenceChar = fenceMatch[1][0];
        fenceLen = fenceMatch[1].length;
      } else if (hasNewline && line.trim() === "") {
        // 代码块外遇到完整空行，说明上一段落已经结束
        safeEnd = nextIdx;
      }
    } else if (
      fenceMatch &&
      fenceMatch[1][0] === fenceChar &&
      fenceMatch[1].length >= fenceLen &&
      fenceMatch[2].trim() === "" &&
      hasNewline
    ) {
      // 围栏代码块闭合且换行结束，立即整块刷出
      inFence = false;
      fenceChar = "";
      fenceLen = 0;
      safeEnd = nextIdx;
    }

    idx = nextIdx;
  }

  const visibleText = text.slice(0, safeEnd);
  return {
    visibleText,
    bufferedChars: Math.max(0, text.length - safeEnd),
    inCodeBlock: inFence,
  };
}
