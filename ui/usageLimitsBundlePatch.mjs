import crypto from "node:crypto";

export const EXPECTED_ORIGINAL_SERVER_ASAR_SHA256 =
  "1A6F9C5A4E467F0870A15C3991D3CA587C900BEFD646F75A9F1BCFAB308C0543";

export const EXPECTED_ORIGINAL_BUNDLE_SHA256 =
  "467D24502AABE8C42E5D0230282C69AF984C87204F27E345E0D88ADE4880B76B";

export const USAGE_LIMITS_ASAR_ENTRY =
  "apps/server/dist/client/assets/UsageLimits-Dc1W_G1R.js";

const ANCHOR_QUOTA_SOURCES =
  "let D;t[27]!==i||t[28]!==a||t[29]!==r?(D=e=>(0,Q.jsxs)(`section`,{className:`space-y-3 rounded-xl border p-4`,children:[(0,Q.jsx)(`h2`,{className:\`text-sm font-medium\`,children:e.label}),e.quotaAccounts?.map(e=>(0,Q.jsxs)(`div`,{className:`space-y-1`,children:[(0,Q.jsx)(`h3`,{className:`text-sm font-medium`,children:e.label}),e.windows.map(e=>{let t=Y(e,r,a);return(0,Q.jsxs)(`div`,{className:`flex justify-between gap-3 text-sm text-muted-foreground`,children:[(0,Q.jsx)(`span`,{children:e.label}),(0,Q.jsxs)(`span`,{children:[i(`{remaining}% left`,{remaining:g(e)}),t?` · ${t}`:``]})]},e.id)})]},e.id))]},e.key),t[27]=i,t[28]=a,t[29]=r,t[30]=D):D=t[30],v=c.map(D);";

const REPLACEMENT_QUOTA_SOURCES =
  "let D;t[27]!==n||t[28]!==r?(D=e=>(0,Q.jsx)(__t3HttpQuotaSection,{source:e,presentations:n,now:r},e.key),t[27]=n,t[28]=r,t[30]=D):D=t[30],v=c.map(D);";

const ANCHOR_FILTER_SOURCES =
  "usageLimitSources:i.usageLimitSources?.flatMap(e=>{let t=e.accounts.filter(e=>u(e.driver));return t.length===0&&e.accounts.length>0?[]:[{...e,accounts:t}]})";

const REPLACEMENT_FILTER_SOURCES =
  "usageLimitSources:i.usageLimitSources?.flatMap(e=>{let t=e.accounts.filter(e=>u(e.driver));if(e.kind===`http`&&e.quotaAccounts){let n=e.quotaAccounts.filter(e=>{let t=__t3HttpQuotaDriver(e.providerInstanceId,i.providers);return t===void 0||u(t)});return n.length===0&&e.quotaAccounts.length>0?[]:[{...e,accounts:t,quotaAccounts:n}]}return t.length===0&&e.accounts.length>0?[]:[{...e,accounts:t}]})";

const ANCHOR_EXPORT =
  "export{We as a,be as c,Ge as i,ve as l,at as n,Ke as o,ot as r,qe as s,tt as t};";

const INJECTED_HELPERS = `
function __t3HttpQuotaDriver(providerInstanceId, providers) {
  if (!providerInstanceId) return void 0;
  const matched = Array.isArray(providers)
    ? providers.find((provider) => provider.instanceId === providerInstanceId)
    : void 0;
  if (matched) return matched.driver;
  const known = Object.values(We).find(
    (entry) => String(entry.driverKind) === String(providerInstanceId),
  );
  return known?.driverKind;
}

function __t3HttpQuotaSplitLabel(label) {
  const separator = " · ";
  const index = label.indexOf(separator);
  if (index <= 0) return { group: null, title: label };
  const group = label.slice(0, index).trim();
  const title = label.slice(index + separator.length).trim();
  if (!group || !title) return { group: null, title: label };
  return { group, title };
}

function __t3HttpQuotaGroupWindows(windows) {
  const groups = [];
  const byKey = new Map();
  for (const win of windows) {
    const parsed = __t3HttpQuotaSplitLabel(win.label);
    const key = parsed.group ?? "__ungrouped__";
    let group = byKey.get(key);
    if (!group) {
      group = { key, title: parsed.group, windows: [] };
      byKey.set(key, group);
      groups.push(group);
    }
    group.windows.push({ window: win, label: parsed.title });
  }
  return groups;
}

function __t3HttpQuotaRemaining(win) {
  if (!Number.isFinite(win.usedPercent)) return 0;
  return g(win);
}

function __t3HttpQuotaProviders(presentations, source) {
  if (!presentations) return [];
  for (const [environmentId, presentation] of presentations) {
    if (source.key === \`\${environmentId}:\${source.id}\`) {
      return presentation.serverConfig?.providers ?? [];
    }
  }
  return [];
}

function __t3HttpQuotaPresentation(account, providers) {
  const id = account.providerInstanceId;
  if (!id) return { driver: null, color: "var(--foreground)" };
  const matched = providers.find((provider) => provider.instanceId === id);
  if (matched) {
    return {
      driver: matched.driver,
      color: l(matched.accentColor) ?? Ye(matched.driver),
    };
  }
  const known = Object.values(We).find(
    (entry) => String(entry.driverKind) === String(id),
  );
  return known
    ? { driver: known.driverKind, color: known.color }
    : { driver: null, color: "var(--foreground)" };
}

function __t3HttpQuotaWindowCard(props) {
  const { label, window: win, color, now } = props;
  const timestampFormat = N(et);
  const gt = c();
  const m = u();
  const remaining = __t3HttpQuotaRemaining(win);
  const resetsIn = Y(win, now, m);
  const resetsAt =
    win.resetsAt && Number.isFinite(Date.parse(win.resetsAt))
      ? R(win.resetsAt, timestampFormat, now, void 0, m)
      : null;
  const summary = resetsIn
    ? gt("{label}: {remaining}% left, {resetsIn}", {
        label: win.label,
        remaining,
        resetsIn,
      })
    : gt("{label}: {remaining}% left", {
        label: win.label,
        remaining,
      });

  return (0, Q.jsxs)("div", {
    className:
      "grid items-center gap-x-6 gap-y-3 rounded-lg border border-border/60 p-4 md:grid-cols-[11rem_minmax(0,1fr)]",
    children: [
      (0, Q.jsxs)("div", {
        className: "flex min-w-0 flex-col gap-1",
        children: [
          (0, Q.jsx)("span", {
            className: "truncate text-sm font-medium text-foreground",
            children: label,
          }),
          (0, Q.jsxs)("span", {
            className: "flex items-baseline gap-2",
            children: [
              (0, Q.jsxs)("span", {
                className: "text-3xl font-semibold text-foreground tabular-nums",
                children: [remaining, "%"],
              }),
              (0, Q.jsx)("span", {
                className: "inline-flex items-center gap-2 text-sm text-muted-foreground",
                children: (0, Q.jsx)("span", {
                  children: (0, Q.jsx)(p, {
                    context: "remaining usage percentage",
                    children: "left",
                  }),
                }),
              }),
            ],
          }),
        ],
      }),
      (0, Q.jsxs)("div", {
        className: "@container/pool min-w-0",
        children: [
          (0, Q.jsxs)(s, {
            render: (0, Q.jsx)("div", {
              role: "meter",
              "aria-valuemin": 0,
              "aria-valuemax": 100,
              "aria-valuenow": remaining,
              "aria-valuetext": \`\${remaining}%\`,
              "aria-label": summary,
              tabIndex: 0,
              className:
                "relative h-5 min-w-0 cursor-default rounded-md bg-muted outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background @2xl/pool:h-8",
            }),
            label: (0, Q.jsxs)("div", {
              className: "flex flex-col gap-0.5",
              children: [
                (0, Q.jsx)("span", {
                  className: "text-foreground",
                  children: gt("{remaining}% left", { remaining }),
                }),
                resetsAt
                  ? (0, Q.jsx)("span", {
                      className: "text-muted-foreground",
                      children: resetsIn
                        ? gt("Resets {resetsAt} · {resetsIn}", { resetsAt, resetsIn })
                        : gt("Resets {resetsAt}", { resetsAt }),
                    })
                  : null,
              ],
            }),
            children: [
              (0, Q.jsx)("div", {
                "aria-hidden": true,
                className: "absolute inset-0 overflow-hidden rounded-md",
                children:
                  remaining > 0
                    ? (0, Q.jsx)("div", {
                        className: "absolute inset-y-0 left-0 rounded-md opacity-35",
                        style: { width: \`\${remaining}%\`, backgroundColor: color },
                      })
                    : null,
              }),
              resetsIn
                ? (0, Q.jsx)("div", {
                    className:
                      "relative hidden h-full min-w-0 items-center gap-1.5 overflow-hidden rounded-md px-2 text-xs @2xl/pool:flex",
                    children: (0, Q.jsx)("span", {
                      className:
                        "ms-auto flex min-w-0 items-center gap-1.5 overflow-hidden rounded-sm bg-background/85 px-1.5 py-0.5 text-2xs whitespace-nowrap text-foreground tabular-nums",
                      children: (0, Q.jsx)("span", {
                        className: "truncate",
                        children: resetsIn,
                      }),
                    }),
                  })
                : null,
            ],
          }),
          resetsIn
            ? (0, Q.jsx)("span", {
                className:
                  "mt-1 block truncate text-2xs text-muted-foreground tabular-nums @2xl/pool:hidden",
                children: resetsIn,
              })
            : null,
        ],
      }),
    ],
  });
}

function __t3HttpQuotaSection(props) {
  const { source, presentations, now } = props;
  const accounts = source.quotaAccounts ?? [];
  const providers = __t3HttpQuotaProviders(presentations, source);
  const sectionDriver =
    accounts
      .map((account) => __t3HttpQuotaPresentation(account, providers).driver)
      .find((driver) => driver !== null) ?? null;

  return (0, Q.jsxs)("section", {
    className: "flex flex-col gap-3",
    children: [
      (0, Q.jsxs)("h2", {
        className: "flex items-center gap-2 text-sm font-medium text-foreground",
        children: [
          sectionDriver
            ? (0, Q.jsx)(J, {
                driverKind: sectionDriver,
                displayName: source.label,
                indicatorBackground: "var(--background)",
                className: "size-5",
                iconClassName: "size-4 text-foreground/80",
              })
            : null,
          (0, Q.jsx)("span", {
            className: "min-w-0 truncate",
            children: source.label,
          }),
        ],
      }),
      accounts.map((account) => {
        const presentation = __t3HttpQuotaPresentation(account, providers);
        const showAccountHeading =
          accounts.length > 1 ||
          !source.label.toLowerCase().includes(account.label.trim().toLowerCase());
        const groups = __t3HttpQuotaGroupWindows(account.windows);
        return (0, Q.jsxs)(
          "div",
          {
            className: "flex flex-col gap-3",
            children: [
              showAccountHeading
                ? (0, Q.jsx)("h3", {
                    className: "text-xs font-medium text-muted-foreground",
                    children: account.label,
                  })
                : null,
              groups.map((group) =>
                (0, Q.jsxs)(
                  "div",
                  {
                    className: "flex flex-col gap-2",
                    children: [
                      group.title
                        ? showAccountHeading
                          ? (0, Q.jsx)("h4", {
                              className: "text-xs font-medium text-muted-foreground",
                              children: group.title,
                            })
                          : (0, Q.jsx)("h3", {
                              className: "text-xs font-medium text-muted-foreground",
                              children: group.title,
                            })
                        : null,
                      group.windows.map((entry) =>
                        (0, Q.jsx)(
                          __t3HttpQuotaWindowCard,
                          {
                            label: entry.label,
                            window: entry.window,
                            color: presentation.color,
                            now,
                          },
                          entry.window.id,
                        ),
                      ),
                    ],
                  },
                  group.key,
                ),
              ),
            ],
          },
          account.id,
        );
      }),
    ],
  });
}
`;

export function sha256Hex(bufferOrString) {
  return crypto.createHash("sha256").update(bufferOrString).digest("hex").toUpperCase();
}

function replaceUnique(source, anchor, replacement, name) {
  const parts = source.split(anchor);
  if (parts.length !== 2) {
    throw new Error(
      `Anchor "${name}" expected exactly 1 match, found ${parts.length - 1}.`,
    );
  }
  return `${parts[0]}${replacement}${parts[1]}`;
}

export function applyUsageLimitsBundlePatch(originalSource) {
  const originalSha256 = sha256Hex(Buffer.from(originalSource, "utf8"));
  if (originalSha256 !== EXPECTED_ORIGINAL_BUNDLE_SHA256) {
    throw new Error(
      `Original bundle SHA-256 mismatch: expected ${EXPECTED_ORIGINAL_BUNDLE_SHA256}, got ${originalSha256}.`,
    );
  }
  if (originalSource.includes("__t3HttpQuotaSection")) {
    throw new Error("Bundle already appears to be patched (__t3HttpQuotaSection found).");
  }

  let patched = replaceUnique(
    originalSource,
    ANCHOR_QUOTA_SOURCES,
    REPLACEMENT_QUOTA_SOURCES,
    "quotaSources.map",
  );
  patched = replaceUnique(
    patched,
    ANCHOR_FILTER_SOURCES,
    REPLACEMENT_FILTER_SOURCES,
    "UsageLimitsSection.usageLimitSources",
  );
  patched = replaceUnique(
    patched,
    ANCHOR_EXPORT,
    `${INJECTED_HELPERS}\n${ANCHOR_EXPORT}`,
    "module export tail",
  );

  const patchedSha256 = sha256Hex(Buffer.from(patched, "utf8"));
  return { patchedSource: patched, originalSha256, patchedSha256 };
}
