
import { useMemo } from "react";
import { marked } from "marked";

type MarkdownPreviewProps = {
  content: string;
};

export function MarkdownPreview({ content }: MarkdownPreviewProps) {
  // 写作页传入的是节流后的正文快照；这里再缓存一次，其他原因的重渲染不再重新解析全文
  const html = useMemo(() => marked.parse(content) as string, [content]);

  return (
    <div
      className="markdown-preview"
      dangerouslySetInnerHTML={{
        __html: html,
      }}
    />
  );
}

