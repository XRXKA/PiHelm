import { useState } from "react";
import { Terminal, ChevronDown, ChevronUp } from "lucide-react";

export function TerminalDockStub() {
	const [expanded, setExpanded] = useState(false);

	return (
		<section className="border-t border-[#283042] bg-[#151922] text-xs">
			<button
				type="button"
				onClick={() => setExpanded((v) => !v)}
				className="flex w-full items-center justify-between px-4 py-1.5 text-left text-[#8b95a7] hover:bg-[#1c2230]"
			>
				<span className="flex items-center gap-2">
					<Terminal size={13} />
					<span className="font-medium text-[#c3cad6]">Shared SSH Terminal</span>
					<span className="rounded bg-[#1c2230] px-1.5 py-0.5 text-[10px] text-amber-300">
						M0 protocol verified · M3 OpenSSH/PTY pending
					</span>
				</span>
				{expanded ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
			</button>
			{expanded && (
				<div className="border-t border-[#283042] bg-[#0f1115] px-4 py-3 text-[11px] text-[#8b95a7]">
					The bounded <code className="text-sky-300">__piHelmTerminalRequest</code> envelope, single-writer lock, human takeover, cross-chunk redaction, and dual-format logging are implemented and verified against a local mock CLI in M0. Embedded <code className="text-slate-300">node-pty</code> + OpenSSH + xterm.js dock arrives in M3.
				</div>
			)}
		</section>
	);
}
