import { useEffect, useRef, useState } from "react";
import { ArrowRight, BookOpen, Headphones, Server, Pause, Play, Terminal, ArrowUpRight } from "lucide-react";

export function Signal({ compact = false }: { compact?: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [paused, setPaused] = useState(() => matchMedia("(prefers-reduced-motion: reduce)").matches);
  const elapsed = useRef(0);
  useEffect(() => {
    const el = canvas.current!,
      ctx = el.getContext("2d");
    if (!ctx) return;
    let frame = 0,
      last = performance.now();
    const draw = (now: number) => {
      if (!paused) frame = requestAnimationFrame(draw);
      if (now - last < 40 && !paused) return;
      if (!paused) elapsed.current += Math.min(80, now - last);
      last = now;
      const t = elapsed.current / 1000,
        w = el.width,
        h = el.height;
      ctx.clearRect(0, 0, w, h);
      function pixel(x: number, y: number, a: number, light = false) {
        ctx!.globalAlpha = Math.min(1, Math.max(0, a));
        ctx!.fillStyle = light ? "#b1fff0" : "#16e6c4";
        ctx!.fillRect(Math.round(x / 6) * 6, Math.round(y / 6) * 6, 4.6, 4.6);
      }
      for (let x = 0; x < w; x += 6) {
        const u = x / w;
        for (let j = 0; j < 38; j++) {
          const phase = t * 0.56 + u * 6 + j * 0.091;
          const y =
            h * (0.53 + 0.21 * Math.sin(phase) + 0.08 * Math.sin(u * 10 - t * 0.7 + j * 0.04)) +
            (j - 19) * h * 0.012;
          const light = (1 + Math.cos(u * 13 - t * 1.2 + j * 0.09)) * 0.5;
          pixel(x, y, (0.08 + 0.68 * light ** 3) * (1 - j / 39), light > 0.96 && j % 7 === 0);
        }
      }
      if (!compact) {
        for (let j = 1; j < 1300; j++) {
          const x = (j * 137.31) % w,
            y = (j * j * 13.43) % h;
          pixel(x, y, 0.11 + 0.1 * Math.sin(t + j), j % 9 === 0);
        }
        // Concentric arches with a moving band of light.
        for (let x = -39; x <= 39; x++)
          for (let y = -39; y < 31; y++) {
            const r = Math.hypot(x, Math.min(y, 0));
            if (r > 38 || r < 11 || r % 10 > 6) continue;
            const a = 0.6 + 0.36 * Math.sin(t * 1.6 - r * 0.18 - y * 0.08);
            pixel(
              w / 2 + x * 6,
              h * 0.52 + y * 6,
              a * (y > 18 ? (31 - y) / 13 : 1),
              r % 10 < 1.4 || a > 0.92,
            );
          }
      }
    };
    draw(last + 50);
    return () => cancelAnimationFrame(frame);
  }, [paused, compact]);
  return (
    <div className={compact ? "signal compact" : "signal"}>
      <canvas aria-hidden="true" ref={canvas} width={compact ? 960 : 900} height={compact ? 210 : 660} />
      <button
        type="button"
        aria-label={paused ? "Play animation" : "Pause animation"}
        onClick={() => setPaused(!paused)}
      >
        {paused ? <Play size={14} /> : <Pause size={14} />}
      </button>
    </div>
  );
}
export function Workspace({
  connect,
  preview,
  error,
}: {
  connect: (data: FormData) => void;
  preview: () => void;
  error: string;
}) {
  return (
    <div className="workspace">
      <div className="portal">
        <a className="brand" href="/">
          <svg viewBox="0 0 36 36" width="32" fill="none" stroke="currentColor" strokeWidth="4.5">
            <path d="M4 32V17a14 14 0 0 1 28 0v15M12 32V17a6 6 0 0 1 12 0v15M20 32V20" />
          </svg>
          Gatehouse
        </a>
        <Signal />
        <div className="portalCopy">
          <div className="eyebrow">Gatehouse / Developer console</div>
          <h1>
            Your tools.
            <br />
            Your <em>permissions.</em>
          </h1>
          <p>Choose who can use your tools and trace each request from permission check to outcome.</p>
        </div>
      </div>
      <div className="entryPane">
        <div>
          <div className="eyebrow">
            <Terminal size={16} /> Workspace access
          </div>
          <h2>Welcome back</h2>
          <p>Explore a sample workspace or connect your local project.</p>
          <button className="primary" onClick={preview}>
            <Headphones size={18} />
            Open HelpDesk preview
            <ArrowRight size={18} />
          </button>
          <small>Sample data only. Changes reset on reload.</small>
          <div className="divide">or connect locally</div>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              connect(new FormData(e.currentTarget));
            }}
          >
            <label>
              Project slug
              <span>
                <Server size={17} />
                <input
                  name="slug"
                  autoComplete="off"
                  required
                  placeholder="helpdesk"
                  defaultValue="helpdesk"
                />
              </span>
            </label>
            {error && <p role="alert">{error}</p>}
            <button className="secondary">
              Connect locally <ArrowRight size={16} />
            </button>
            <p>
              Local access has no sign-in. Changes write to PostgreSQL. Use only on a trusted development
              machine.
            </p>
          </form>
          <a href="/guide">
            <BookOpen size={16} />
            Developer guide <ArrowUpRight size={14} />
          </a>
        </div>
      </div>
    </div>
  );
}
