import { useState } from "react";
import {
  Activity,
  CheckCircle2,
  ShieldOff,
  Boxes,
  ArrowUpRight,
  ArrowRight,
  CalendarDays,
} from "lucide-react";
import { trend, type Call, type Snapshot } from "./data";
const colors = ["#39e1c8", "#43d9aa", "#ffab69", "#72baff"];
export function Calls({ calls, open }: { calls: Call[]; open: (c: Call) => void }) {
  return (
    <div className="scroll">
      <table>
        <thead>
          <tr>
            {["Tool", "Customer", "Outcome", "Time", ""].map((t) => (
              <th key={t}>{t}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {calls.map((c, i) => (
            <tr key={i} onClick={() => open(c)}>
              <td>
                <button className="code">{c.tool_name}</button>
              </td>
              <td>{c.customer_id || "Unknown"}</td>
              <td>
                <span className={"badge " + c.outcome}>{c.outcome.replaceAll("_", " ")}</span>
              </td>
              <td>{new Date(c.created_at).toLocaleString()}</td>
              <td>
                <ArrowUpRight size={15} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {!calls.length && <p>No calls match this view.</p>}
    </div>
  );
}
function curve(values: number[], w: number, h: number, max: number) {
  const y = values.map((v) => h - (v * h) / max),
    dx = w / (values.length - 1);
  return y.reduce(
    (s, v, i) =>
      i
        ? s +
          " C " +
          (i - 0.5) * dx +
          " " +
          y[i - 1] +
          " " +
          (i - 0.5) * dx +
          " " +
          v +
          " " +
          i * dx +
          " " +
          v
        : "M0 " + v,
    "",
  );
}
export function Overview({
  data,
  go,
  open,
  local,
}: {
  data: Snapshot;
  go: (p: string) => void;
  open: (c: Call) => void;
  local: boolean;
}) {
  const [days, setDays] = useState(14),
    [hover, setHover] = useState<number>();
  const series = trend(data.calls, days);
  const counts = series.map((x) => x.calls),
    success = series.map((x) => x.success),
    denied = series.map((x) => x.refused);
  const total = counts.reduce((a, b) => a + b, 0),
    ok = success.reduce((a, b) => a + b, 0),
    no = denied.reduce((a, b) => a + b, 0);
  const tools = data.tools.filter((t) => t.version_id === data.versions.find((v) => v.status === "live")?.id);
  const max = Math.ceil(Math.max(...counts, 1) / 4 / 10) * 40;
  const items = [
    ["Successful", ok, colors[1]],
    ["Refused", no, colors[2]],
    ["Other", total - ok - no, "#a89af8"],
  ] as const;
  const stats = [
    { title: "Total calls", value: total.toLocaleString(), vals: counts, icon: Activity, page: "activity" },
    {
      title: "Success rate",
      value: total ? ((ok / total) * 100).toFixed(1) + "%" : "—",
      vals: series.map((s) => (s.calls ? (s.success / s.calls) * 100 : 0)),
      icon: CheckCircle2,
      page: "activity",
    },
    { title: "Refused calls", value: no, vals: denied, icon: ShieldOff, page: "activity" },
    { title: "Live tools", value: tools.length, vals: [], icon: Boxes, page: "tools" },
  ];
  const point = hover === undefined ? undefined : series[hover];
  return (
    <>
      <div className="flex justify-between items-center gap-3 flex-wrap">
        <h2>Runtime overview</h2>
        <label className="range">
          <CalendarDays size={16} />
          <select aria-label="Time range" value={days} onChange={(e) => setDays(+e.target.value)}>
            {[7, 14, 30].map((n) => (
              <option key={n} value={n}>
                Last {n} days
              </option>
            ))}
          </select>
        </label>
      </div>
      {local && (
        <small>
          Metrics cover up to the 500 most recent project calls. Live tools reflect current settings.
        </small>
      )}
      <div className="stats">
        {stats.map(({ title, icon: Icon, value, vals, page }, i) => (
          <button className="card stat" key={title} onClick={() => go(page)}>
            <label>
              <Icon size={17} color={colors[i]} />
              {title}
            </label>
            <div className="flex justify-between items-center">
              <strong>{value}</strong>
              {vals.length ? (
                <svg width="42%" height="33" viewBox="0 0 110 34" preserveAspectRatio="none">
                  <path
                    d={curve(
                      vals.map((v) => v - Math.min(...vals)),
                      110,
                      30,
                      Math.max(...vals) - Math.min(...vals) || 1,
                    )}
                    transform="translate(0 2)"
                    stroke={colors[i]}
                    strokeWidth="2"
                    fill="none"
                  />
                </svg>
              ) : (
                <ArrowUpRight size={19} color={colors[i]} />
              )}
            </div>
          </button>
        ))}
      </div>
      <div className="charts">
        <section className="card">
          <div className="line">
            <h3>Call volume</h3>
            <span className="legend">
              <i />
              Tool calls
            </span>
          </div>
          <div className="plot">
            <div className="yaxis">
              {[4, 3, 2, 1, 0].map((i) => (
                <small key={i}>{(i * max) / 4}</small>
              ))}
            </div>
            <div
              className="graph"
              onPointerLeave={() => setHover(undefined)}
              onPointerMove={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                setHover(Math.round(((e.clientX - r.left) / r.width) * (days - 1)));
              }}
            >
              <svg width="100%" height="100%" viewBox="0 0 600 170" preserveAspectRatio="none">
                <defs>
                  <linearGradient id="fill" x2="0" y2="1">
                    <stop stopColor="#39e1c8" stopOpacity=".25" />
                    <stop offset="1" stopColor="#39e1c8" stopOpacity=".015" />
                  </linearGradient>
                </defs>
                {[0, 1, 2, 3, 4].map((i) => (
                  <path key={i} d={"M0 " + i * 42.5 + "h600"} stroke="#2b393d" strokeDasharray="4 4" />
                ))}
                <path d={curve(counts, 600, 170, max) + " L600 170H0Z"} fill="url(#fill)" />
                <path
                  d={curve(counts, 600, 170, max)}
                  fill="none"
                  stroke={colors[0]}
                  strokeWidth="3"
                  vectorEffect="non-scaling-stroke"
                />
              </svg>
              {point && hover !== undefined && (
                <div className="pointer" style={{ left: (hover / (days - 1)) * 100 + "%" }}>
                  <b style={{ right: hover > days / 2 ? 6 : undefined }}>
                    {point.date} · {point.calls} calls
                  </b>
                </div>
              )}
              <div className="xaxis">
                {Array.from({ length: 5 }, (_, i) => (
                  <small key={i}>{series[Math.round((i * (days - 1)) / 4)]?.date}</small>
                ))}
              </div>
            </div>
          </div>
        </section>
        <section className="card outcomes">
          <h3>Call outcomes</h3>
          <div
            className="ring"
            style={{
              background: total
                ? "conic-gradient(#43d9aa " +
                  (ok / total) * 100 +
                  "%,#ffab69 0 " +
                  ((ok + no) / total) * 100 +
                  "%,#a89af8 0)"
                : "#253137",
            }}
          >
            <div>
              <strong>{total.toLocaleString()}</strong>
              <small>Calls</small>
            </div>
          </div>
          {items.map(([name, num, color]) => (
            <div className="line" key={name}>
              <span className="legend">
                <i style={{ background: color }} />
                {name}
              </span>
              <b>{num.toLocaleString()}</b>
            </div>
          ))}
        </section>
      </div>
      <section className="card">
        <div className="line">
          <h3>Recent calls</h3>
          <button className="text" onClick={() => go("activity")}>
            View all <ArrowRight size={15} />
          </button>
        </div>
        <Calls calls={data.calls.slice(0, 5)} open={open} />
      </section>
    </>
  );
}
