import { useState, useEffect, useRef } from "react";
import {
  ArrowUpRight,
  ArrowRight,
  Pause,
  Play,
  Menu,
  X,
  Check,
  ShieldCheck,
  Minus,
  Plus,
} from "lucide-react";
import "./home.css";

const steps = ["Pass valid", "Tool live", "Customer allowed", "Inputs valid", "Confirmation"];
const scenarios = [
  {
    name: "Allowed",
    title: "Alice asks to list her tickets.",
    result: "All five checks passed. HelpDesk receives the request as Alice.",
  },
  {
    name: "Refused",
    title: "Bob asks to create a ticket.",
    result: "Stopped at permission check 3. Bob can only list tickets. HelpDesk receives nothing.",
    stop: 2,
  },
  {
    name: "Confirmation",
    title: "Alice asks to close ticket #42.",
    result: "Waiting at check 5. Alice must confirm the exact ticket before HelpDesk can close it.",
    stop: 4,
  },
];
function Gate() {
  const ref = useRef<HTMLCanvasElement>(null);
  const [paused, setPaused] = useState(() => matchMedia("(prefers-reduced-motion: reduce)").matches);
  const time = useRef(0);
  useEffect(() => {
    const canvas = ref.current!,
      ctx = canvas.getContext("2d")!;
    let frame = 0,
      last = performance.now();
    function draw(now: number) {
      if (!paused) time.current += Math.min(60, now - last);
      last = now;
      const t = time.current / 1000;
      ctx.clearRect(0, 0, 1280, 544);
      // Sample three silhouettes on a common grid, moving one diagonal at a time.
      for (let y = -16; y <= 16; y++)
        for (let x = -39; x <= 39; x++) {
          const a = Math.abs(x),
            r = Math.round(Math.hypot(x, Math.min(0, y + 1)));
          const arch = ((r >= 10 && r <= 12) || (r >= 5 && r <= 7)) && y <= 11;
          const shield =
            y >= -12 + a * 0.35 &&
            y <= 12 - (a / 10) ** 2 * 9 &&
            a <= 11 &&
            (a >= 9 || y <= -9 + a * 0.35 || y >= 9 - (a / 10) ** 2 * 9);
          const tick = x >= -5 && x <= 6 && Math.abs(y - (4 - Math.abs(x + 2))) < 1.6;
          const forms = [arch || (a <= 1 && y >= -1 && y <= 11), shield || tick, arch || tick];
          const phase = ((t + 15 - (x + y) * 0.037) % 15) / 5;
          const n = Math.floor(phase),
            blend = Math.max(0, ((phase % 1) - 0.75) * 4);
          const strength = Number(forms[n]) * (1 - blend) + Number(forms[(n + 1) % 3]) * blend;
          const noise = (((Math.sin(x * 45.317 + y * 73.341) * 4321.51) % 1) + 1) % 1;
          const pulse = (t * 10 - x + 120) % 40;
          const track = a >= 14 && a < 36 && (y === 0 || Math.abs(y) === 4 + Math.max(0, 21 - a));
          const glint = track && pulse < 7;
          const hot = (n === 1 && tick) || (pulse < 3 && strength && noise > 0.48);
          const ambient = noise > 0.84 && Math.hypot(x, y) < 16;
          const alpha =
            strength ||
            (track ? (glint ? 1 - pulse / 8 : 0.11) : ambient ? 0.09 + 0.09 * Math.sin(t * 2 + x) : 0);
          if (!alpha) continue;
          ctx.globalAlpha = alpha;
          ctx.fillStyle = hot || glint ? "#00b8ac" : noise > 0.8 ? "#586f73" : "#182a30";
          ctx.fillRect(634 + x * 16, 266 + y * 16, 12, 12);
        }
      ctx.globalAlpha = 1;
      if (!paused) frame = requestAnimationFrame(draw);
    }
    draw(last);
    return () => cancelAnimationFrame(frame);
  }, [paused]);
  return (
    <div className="gateArt">
      <canvas
        ref={ref}
        width="1280"
        height="544"
        role="img"
        aria-label="Pixels form the Gatehouse arch and a shield as requests flow through it."
      />
      <button aria-label={paused ? "Play animation" : "Pause animation"} onClick={() => setPaused(!paused)}>
        {paused ? <Play size={15} /> : <Pause size={15} />}
      </button>
    </div>
  );
}
export default function Home() {
  const [agent, setAgent] = useState(false),
    [menu, setMenu] = useState(false),
    [active, setActive] = useState("home"),
    [scenario, setScenario] = useState(0);
  const example = scenarios[scenario]!;
  const links = { home: "Home", workflow: "How it works", checks: "Permission checks", questions: "FAQ" };
  useEffect(() => {
    function scroll() {
      setActive(
        Object.keys(links)
          .filter((id) => document.getElementById(id)!.getBoundingClientRect().top < 180)
          .pop() || "home",
      );
    }
    window.addEventListener("scroll", scroll);
    return () => window.removeEventListener("scroll", scroll);
  }, []);
  return (
    <div className="landing" id="home">
      <div className="rail">
        <div className="railInner">
          <a href="#home" className="wordmark">
            <svg viewBox="0 0 32 32" width="25" fill="none" stroke="currentColor" strokeWidth="4">
              <path d="M3 30V15a13 13 0 0 1 26 0v15M10 30V15a6 6 0 0 1 12 0v15M16 30V18" />
            </svg>
            gatehouse
          </a>
          <button className="navToggle" aria-label="Toggle menu" onClick={() => setMenu(!menu)}>
            {menu ? <X /> : <Menu />}
          </button>
          <div className={"railNav " + (menu ? "expanded" : "")}>
            <div className="switch">
              {["Human", "Agent"].map((s, i) => (
                <button
                  key={s}
                  aria-pressed={agent === !!i}
                  onClick={() => {
                    setAgent(!!i);
                    setMenu(false);
                    window.scrollTo(0, 0);
                  }}
                >
                  {s}
                </button>
              ))}
            </div>
            {Object.entries(links).map(([id, label]) => (
              <a
                key={id}
                onClick={() => setMenu(false)}
                className={active === id ? "here" : ""}
                href={"#" + id}
              >
                {label}
              </a>
            ))}
            <a href="/guide">
              Guide <ArrowUpRight />
            </a>
            <a href="/overview">
              Console <ArrowUpRight />
            </a>
          </div>
        </div>
      </div>
      <div className="reading">
        <div className="notice">
          Explore the HelpDesk preview <a href="/overview">Open console ↗</a>
        </div>
        <div className="copy">
          <div className="kicker">
            <span>
              <ShieldCheck size={19} />
            </span>
            Developer preview
          </div>
          <h1 key={String(agent)}>
            {agent
              ? "connect your assistant to tools your customers can use."
              : "give AI assistants access to your app, one permission at a time."}
          </h1>
          <p>
            {agent
              ? "Discover permitted tools over MCP. Each call runs as the signed-in customer, with a confirmation step for sensitive actions."
              : "Turn your existing API into MCP tools. Choose who can use each tool and see what happened on every call."}
          </p>
          <div className="actions">
            <a href="/overview">
              Open console <ArrowUpRight size={16} />
            </a>
            <a href="#checks">
              Try a request <ArrowRight size={16} />
            </a>
          </div>
          <div className="help">
            New to MCP? <a href="/guide">Read the developer guide</a>
          </div>
          <Gate />
          <section id="workflow">
            <h2>from API to customer action.</h2>
            <p>Follow one HelpDesk operation through the planned discovery and review process.</p>
            <div className="steps">
              {[
                [
                  "Discover",
                  "GET /tickets",
                  "The worker finds the operation in the API document or source code.",
                ],
                [
                  "Draft",
                  "list_my_tickets",
                  "The model suggests a tool and cites evidence. A developer reviews the draft.",
                ],
                [
                  "Publish",
                  "Alice · allowed",
                  "The developer sets access. The runtime checks it again on each request.",
                ],
              ].map(([name, code, desc], i) => (
                <div key={name}>
                  <strong>
                    0{i + 1} / {name}
                  </strong>
                  <code>{code}</code>
                  <p>{desc}</p>
                </div>
              ))}
            </div>
            <a className="more" href="/proposals">
              See what a real demo run proposed ↗
            </a>
          </section>
          <section id="checks">
            <h2>what happens when a tool is called?</h2>
            <p>Choose a sample request to see where the runtime stops. This simulation makes no API calls.</p>
            <div className="switch">
              {scenarios.map((s, i) => (
                <button key={s.name} onClick={() => setScenario(i)} aria-pressed={scenario === i}>
                  {s.name}
                </button>
              ))}
            </div>
            <div className="simulation" key={scenario} aria-live="polite">
              <b>{example.title}</b>
              {steps.map((s, i) => (
                <div
                  key={s}
                  style={{ animationDelay: i * 160 + "ms" }}
                  className={i === (example.stop ?? 5) ? "stop" : i > (example.stop ?? 5) ? "skipped" : ""}
                >
                  <span>0{i + 1}</span>
                  {s}
                  {i === (example.stop ?? 5) ? (
                    scenario === 2 ? (
                      "Waiting"
                    ) : (
                      "Denied"
                    )
                  ) : i > (example.stop ?? 5) ? (
                    "Skipped"
                  ) : (
                    <Check size={18} />
                  )}
                </div>
              ))}
              <p>{example.result}</p>
            </div>
            <a className="more" href="/access">
              Explore customer permissions ↗
            </a>
          </section>
          <section id="questions">
            <h2>frequently asked questions.</h2>
            {[
              [
                "What is MCP?",
                "The Model Context Protocol gives assistants a common way to discover and call tools. Gatehouse connects those tools to an existing HTTP API.",
              ],
              [
                "Can the AI grant access?",
                "Only the developer sets access. The discovery model can suggest a tool and report risks.",
              ],
              [
                "Does Gatehouse run repository code?",
                "The worker reads one chosen commit, scans files for secrets and parses source text. Customer calls go to the running app through its API.",
              ],
              [
                "What can I try today?",
                "Sign in, and look at the example with made-up HelpDesk data or create a project for your own app. Developers sign in with an account. Customers connect their AI assistant with the MCP link, and sign in on your app’s own login page.",
              ],
            ].map(([q, a]) => (
              <details key={q}>
                <summary>
                  {q}
                  <Plus />
                  <Minus />
                </summary>
                <p>{a}</p>
              </details>
            ))}
          </section>
          <footer>
            Gatehouse <a href="#home">Back to top ↑</a>
          </footer>
        </div>
      </div>
    </div>
  );
}
