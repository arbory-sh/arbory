import type {
  MigrationCompatibilityReport,
  MigrationMappingItem,
  RuntimeKind,
  UnrestorableEntry,
} from "./types.js";

export function createMigrationReport(params: {
  source_runtime: RuntimeKind;
  target_runtime: RuntimeKind;
  agent_uid: string;
  agent_name: string;
  generated_at?: string;
  mappings: MigrationMappingItem[];
  warnings?: string[];
  unrestorable?: UnrestorableEntry[];
  next_steps?: string[];
}): MigrationCompatibilityReport {
  return {
    source_runtime: params.source_runtime,
    target_runtime: params.target_runtime,
    agent_uid: params.agent_uid,
    agent_name: params.agent_name,
    generated_at: params.generated_at ?? new Date().toISOString(),
    // Copy exactly the schema fields so planners may carry extra metadata internally.
    mappings: params.mappings.map((m) => ({
      slot: m.slot,
      source_path: m.source_path,
      target_path: m.target_path,
      fidelity: m.fidelity,
      note: m.note,
    })),
    warnings: params.warnings ?? [],
    unrestorable: params.unrestorable ?? [],
    next_steps: params.next_steps ?? [],
  };
}

export function formatMigrationReportMarkdown(report: MigrationCompatibilityReport): string {
  const lines: string[] = [
    `# Migration Compatibility Report`,
    ``,
    `- **Agent:** ${report.agent_name} (\`${report.agent_uid}\`)`,
    `- **Route:** \`${report.source_runtime}\` -> \`${report.target_runtime}\``,
    `- **Generated:** ${report.generated_at}`,
    ``,
    `## Mapped Components`,
    ``,
    `| Slot | Source | Target | Fidelity | Note |`,
    `|---|---|---|---|---|`,
  ];

  for (const m of report.mappings) {
    lines.push(
      `| ${m.slot} | \`${m.source_path}\` | ${m.target_path ? `\`${m.target_path}\`` : "_omitted_"} | **${m.fidelity}** | ${m.note} |`,
    );
  }

  if (report.warnings.length > 0) {
    lines.push("", "## Warnings", "");
    for (const w of report.warnings) lines.push(`- ${w}`);
  }

  if (report.unrestorable.length > 0) {
    lines.push("", "## Not Migrated / Manual Follow-Up", "");
    for (const u of report.unrestorable) lines.push(`- **${u.category}**: ${u.summary}`);
  }

  if (report.next_steps.length > 0) {
    lines.push("", "## Next Steps", "");
    for (const s of report.next_steps) lines.push(`1. ${s}`);
  }

  return lines.join("\n") + "\n";
}
