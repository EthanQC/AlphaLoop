// AlphaLoop 的字标和标记：一笔画出的 α，左边是一个闭合的环（Loop），右上的端点是最新的一个点。
// 页面用 Wordmark 画站名（size 是高度，单位像素），RingMark 是小标记；转起来时只画那个环，就是加载动画。
// 站点的配色、字体和圆角在 theme.css 里，随这个文件进每一页。
import { SITE } from "../site.ts";
import "./theme.css";

/** The α as one stroke on a 24 × 24 grid; logo.svg and the wordmark files draw the same line. */
const ALPHA = "M20 5.5C16.8 12 13.6 18 8.8 18a6 6 0 0 1 0-12c4.8 0 8 6 11.2 12.5";

export function Wordmark({ size = 24, className = "", title = SITE.name }: { size?: number; className?: string; title?: string }) {
  return (
    <span className={`inline-flex items-center whitespace-nowrap font-bold leading-none tracking-[0.01em] ${className}`} style={{ fontSize: Math.round(size * 0.8) }} aria-label={title} role="img">
      <svg viewBox="0 0 24 24" className="mr-[0.3em] size-[1.1em] shrink-0 text-accent" aria-hidden="true">
        <path d={ALPHA} fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
        <circle cx="20" cy="5.5" r="2.3" className="fill-ok" />
      </svg>
      <span aria-hidden="true">Alpha<span className="text-accent">Loop</span></span>
    </span>
  );
}

/** The mark in one colour; spinning, only its loop is drawn, and that is the loader. */
export function RingMark({ className = "", spinning = false }: { className?: string; spinning?: boolean }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true">
      {spinning ? (
        <g style={{ transformOrigin: "12px 12px", animation: "spin-slow 1.1s linear infinite" }}>
          <path d="M17.7 5.2A9 9 0 1 0 21 12" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" />
        </g>
      ) : (
        <>
          <path d={ALPHA} fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
          <circle cx="20" cy="5.5" r="2.3" fill="currentColor" />
        </>
      )}
    </svg>
  );
}
