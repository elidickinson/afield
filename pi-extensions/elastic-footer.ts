/**
 * Built-in footer minus "(auto)" and "(sub)".
 * On narrow screens the R/W cache token counts are dropped first, then the ↑/↓ token counts,
 * then the provider, then the cost, then the model is truncated.
 * /footer shows all parts regardless of width.
 */

import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

// Parts dropped from line 2, in this order, until it fits
const DROP_ORDER = ["cache", "tokens", "provider", "cost"] as const;

function formatTokens(n: number): string {
	if (n < 1000) return n.toString();
	if (n < 10000) return `${(n / 1000).toFixed(1)}k`;
	if (n < 1000000) return `${Math.round(n / 1000)}k`;
	if (n < 10000000) return `${(n / 1000000).toFixed(1)}M`;
	return `${Math.round(n / 1000000)}M`;
}

function sessionStats(ctx: ExtensionContext) {
	let input = 0;
	let output = 0;
	let cacheRead = 0;
	let cacheWrite = 0;
	let cost = 0;
	let cacheHit: number | undefined;
	let latest: AssistantMessage | undefined;
	const add = (u: Usage) => {
		input += u.input;
		output += u.output;
		cacheRead += u.cacheRead;
		cacheWrite += u.cacheWrite;
		cost += u.cost.total;
	};
	for (const e of ctx.sessionManager.getEntries()) {
		if (e.type === "usage") add(e.usage);
		else if ((e.type === "branch_summary" || e.type === "compaction") && e.usage) add(e.usage);
		else if (e.type === "message" && e.message.role === "toolResult" && e.message.usage) add(e.message.usage);
		else if (e.type === "message" && e.message.role === "assistant") {
			const u = e.message.usage;
			add(u);
			const prompt = u.input + u.cacheRead + u.cacheWrite;
			cacheHit = prompt > 0 ? (u.cacheRead / prompt) * 100 : undefined;
		}
	}
	// Latest successful response on the current branch: the physical model behind a virtual selection
	for (const e of ctx.sessionManager.getBranch()) {
		if (e.type === "message" && e.message.role === "assistant" && e.message.stopReason !== "error" && e.message.stopReason !== "aborted") {
			latest = e.message;
		}
	}
	return { input, output, cacheRead, cacheWrite, cost, cacheHit, latest, usage: ctx.getContextUsage() };
}

export default function (pi: ExtensionAPI) {
	// Full (un-dropped) footer lines from the latest render, for /footer
	let full: string[] = [];
	pi.registerCommand("footer", {
		description: "Show all footer stats, even parts hidden by narrow width",
		handler: async (_args, ctx) => {
			ctx.ui.notify(full.join("\n"), "info");
		},
	});

	pi.on("session_start", (_event, ctx) => {
		ctx.ui.setFooter((tui, theme, footerData) => {
			const unsub = footerData.onBranchChange(() => tui.requestRender());
			let cacheKey = "";
			let cachedModel: ExtensionContext["model"];
			let cached: ReturnType<typeof sessionStats>;

			return {
				dispose: unsub,
				invalidate() {},
				render(width: number): string[] {
					const sm = ctx.sessionManager;
					const model = ctx.model;
					// Every append moves the leaf. Avoid getEntries(), which copies the session on every frame.
					const key = `${sm.getSessionId()}:${sm.getLeafId()}`;
					if (key !== cacheKey || model !== cachedModel) {
						cached = sessionStats(ctx);
						cacheKey = key;
						cachedModel = model;
					}
					const { input, output, cacheRead, cacheWrite, cost, cacheHit, latest, usage } = cached;

					// Line 1: cwd (branch) • session name
					let pwd = sm.getCwd();
					const home = process.env.HOME;
					if (home && (pwd === home || pwd.startsWith(`${home}/`))) pwd = `~${pwd.slice(home.length)}`;
					const branch = footerData.getGitBranch();
					if (branch) pwd += ` (${branch})`;
					const name = sm.getSessionName();
					if (name) pwd += ` • ${name}`;

					// Line 2 left: ↑↓, R/W, CH, cost, context
					const pct = usage?.percent ?? 0;
					const window = usage?.contextWindow ?? model?.contextWindow ?? 0;
					const pctStr = usage?.percent != null ? `${pct.toFixed(1)}%` : "?";
					let ctxStr = `${pctStr}/${formatTokens(window)}`;
					if (pct > 90) ctxStr = theme.fg("error", ctxStr);
					else if (pct > 70) ctxStr = theme.fg("warning", ctxStr);
					const ch = (cacheRead > 0 || cacheWrite > 0) && cacheHit !== undefined ? `CH${cacheHit.toFixed(1)}%` : undefined;
					const costStr = cost ? `$${cost.toFixed(3)}` : undefined;
					const inStr = input ? `↑${formatTokens(input)}` : undefined;
					const outStr = output ? `↓${formatTokens(output)}` : undefined;
					const readStr = cacheRead ? `R${formatTokens(cacheRead)}` : undefined;
					const writeStr = cacheWrite ? `W${formatTokens(cacheWrite)}` : undefined;
					const dropped = new Set<(typeof DROP_ORDER)[number]>();
					const left = () =>
						[
							!dropped.has("tokens") && inStr,
							!dropped.has("tokens") && outStr,
							!dropped.has("cache") && readStr,
							!dropped.has("cache") && writeStr,
							ch,
							!dropped.has("cost") && costStr,
							ctxStr,
						].filter(Boolean).join(" ");

					// Line 2 right: model • thinking [→ routed • thinking]
					let right = model?.id ?? "no-model";
					if (model?.reasoning) {
						const level = pi.getThinkingLevel();
						right += level === "off" ? " • thinking off" : ` • ${level}`;
					}
					if (model?.api === "pi-virtual" && latest) {
						right += ` → ${latest.model}${latest.thinkingLevel ? ` • ${latest.thinkingLevel}` : ""}`;
					}
					const withProvider = model && footerData.getAvailableProviderCount() > 1 ? `(${model.provider}) ${right}` : right;
					full = [pwd, left(), withProvider];

					const fits = (l: string, r: string) => visibleWidth(l) + 2 + visibleWidth(r) <= width;
					const build = () => ({ l: left(), r: dropped.has("provider") ? right : withProvider });
					let { l, r } = build();
					for (const part of DROP_ORDER) {
						if (fits(l, r)) break;
						dropped.add(part);
						({ l, r } = build());
					}
					l = truncateToWidth(l, width, "...");
					const room = width - visibleWidth(l) - 2;
					r = room > 0 ? truncateToWidth(r, room, "") : "";
					const pad = " ".repeat(Math.max(0, width - visibleWidth(l) - visibleWidth(r)));
					// Dim each part separately: a colored context % ends with a reset that would clear an outer dim
					const lines = [
						truncateToWidth(theme.fg("dim", pwd), width, theme.fg("dim", "...")),
						theme.fg("dim", l) + theme.fg("dim", pad + r),
					];

					const statuses = footerData.getExtensionStatuses();
					if (statuses.size > 0) {
						const text = [...statuses.entries()]
							.sort(([a], [b]) => a.localeCompare(b))
							.map(([, t]) => t.replace(/[\r\n\t]/g, " ").replace(/ +/g, " ").trim())
							.join(" ");
						lines.push(truncateToWidth(text, width, theme.fg("dim", "...")));
					}
					return lines;
				},
			};
		});
	});
}
