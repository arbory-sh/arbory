import type { MoveItem, MoveReason } from "./move-list.js";
import type { AgentMetadata, RuntimeKind } from "./types.js";

export type SettingOutcomeKind = "openbot_convert" | "openbot_record" | "buzz" | "openclaw";

export interface SettingOutcome {
  target: SettingOutcomeKind;
  source_runtime: RuntimeKind;
  /** True when the display name was shortened to OpenBot's limit. */
  name_shortened?: boolean;
  /** True when the title (or theme fallback) was shortened to OpenBot's limit. */
  title_shortened?: boolean;
  /** True when the description was moved into AGENTS.md / description.md. */
  description_moved?: boolean;
  /** True when an OpenBot record carries a valid provider and model. */
  record_has_model?: boolean;
  /** Limits that OpenBot restore had to fill with the strictest value (plain-word descriptions or field names). */
  filled_limits?: readonly string[];
  /** True when OpenBot restore emits the access limits item (always true for OpenBot targets). */
  include_access_limits?: boolean;
  /** Extra MCP server names collected from non-schema fields (never credentials). */
  mcp_server_names?: readonly string[];
  /** Buzz target mode: pack vs relay. */
  buzz_target_mode?: "pack" | "relay";
  /** True when agent details were dropped because they can come from an untrusted file. */
  dropped_agent_details?: boolean;
  /** True when OpenClaw restore will use an IDENTITY.md file (existing or generated). */
  openclaw_has_identity_md?: boolean;
}

type FieldDecision = "emit" | "skip_not_a_setting" | "handled_with_model";

/**
 * Exhaustive map over every field of `AgentMetadata`. Adding a new field to `AgentMetadata`
 * fails compilation until its move-list behavior is decided here.
 */
const AGENT_FIELD_TABLE: Record<keyof AgentMetadata, FieldDecision> = {
  // Internal runtime identifier; the human-facing name is `display_name`.
  name: "skip_not_a_setting",
  display_name: "emit",
  title: "emit",
  description: "emit",
  emoji: "emit",
  theme: "emit",
  // The avatar file itself (or its skipped entry) is the item.
  avatar_path: "skip_not_a_setting",
  // Internal flag about where OpenClaw read identity metadata from.
  identity_config_override: "skip_not_a_setting",
  model: "handled_with_model",
  provider: "handled_with_model",
  runtime_hint: "emit",
  skill_allowlist: "emit",
  declared_plugins: "emit",
  declared_mcp_servers: "emit",
  channel_types: "emit",
  // Scheduled jobs have their own `job` items.
  routines_metadata: "skip_not_a_setting",
  buzz_npub: "emit",
  buzz_relay_url: "emit",
};

const KNOWN_AGENT_KEYS = new Set<string>(Object.keys(AGENT_FIELD_TABLE));

const EXTRA_KEY_LABELS: Readonly<Record<string, string>> = {
  buzz_persona_config: "Buzz persona settings",
  buzz_mcp_servers: "Buzz MCP server settings",
  buzz_nip_ap: "Buzz public profile settings",
  mcp_servers: "MCP server settings",
};

function hasText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isEmptySetting(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === "string") return value.trim().length === 0;
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

function extraKeyPlainWords(key: string): string {
  const known = EXTRA_KEY_LABELS[key];
  if (known) return known;
  const words = key.replaceAll("_", " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "Extra setting";
}

function settingItem(
  name: string,
  group: MoveItem["group"],
  reasons: MoveReason[],
  note: string | null,
  kind: MoveItem["kind"] = "setting",
): MoveItem {
  return {
    kind,
    name,
    group,
    reasons,
    notes: note ? [note] : [],
    bundle_paths: [],
  };
}

function connectionNote(sourceRuntime: RuntimeKind, target: SettingOutcomeKind, kindLabel: string): string {
  if (target === "openclaw") {
    return "A restore to OpenClaw never writes openclaw.json.";
  }
  if (target === "openbot_convert" || target === "openbot_record") {
    if (sourceRuntime === "openclaw") {
      return "This OpenClaw uses it. Arbory cannot tell that this agent uses it.";
    }
    return `OpenBot does not import this ${kindLabel}. Reconnect it after the import.`;
  }
  return `Buzz does not import this ${kindLabel}.`;
}

/**
 * Builds `name`, `setting`, and `connection` items from a SAFE `AgentMetadata` object
 * and the planner's outcome for the target runtime. Never prints extra key values.
 */
export function settingItems(agent: AgentMetadata, outcome: SettingOutcome): MoveItem[] {
  const items: MoveItem[] = [];
  const { target, source_runtime: sourceRuntime } = outcome;
  const dropped = Boolean(outcome.dropped_agent_details);

  const hasTitle = hasText(agent.title);
  const hasDescription = hasText(agent.description);
  const hasTheme = hasText(agent.theme);
  const hasModel = hasText(agent.model);
  const hasProvider = hasText(agent.provider);

  const openClawIdentityOverride =
    target === "openclaw" &&
    agent.identity_config_override === true &&
    outcome.openclaw_has_identity_md !== false;
  const openClawOverrideNote =
    "openclaw.json of the old agent sets this, and a restore does not write that file. Check it after the restore.";

  if (!dropped) {
    // Display name
    if (hasText(agent.display_name)) {
      if ((target === "openbot_convert" || target === "openbot_record") && outcome.name_shortened) {
        items.push(
          settingItem(
            agent.display_name,
            "changes",
            ["shortened"],
            "Shortened to fit OpenBot's agent name limit.",
            "name",
          ),
        );
      } else if (target === "openclaw") {
        items.push(
          openClawIdentityOverride
            ? settingItem(agent.display_name, "changes", ["set_again"], openClawOverrideNote, "name")
            : settingItem(
                agent.display_name,
                "comes_along",
                [],
                outcome.openclaw_has_identity_md === false
                  ? "Written into a generated IDENTITY.md file."
                  : "Carried in IDENTITY.md.",
                "name",
              ),
        );
      } else {
        items.push(
          settingItem(agent.display_name, "comes_along", [], null, "name"),
        );
      }
    }

    // Title
    if (hasTitle) {
      if (target === "openbot_convert") {
        items.push(
          outcome.title_shortened
            ? settingItem("Title", "changes", ["shortened"], "Shortened to fit OpenBot's title limit.")
            : settingItem("Title", "comes_along", [], null),
        );
      } else if (target === "openbot_record") {
        items.push(settingItem("Title", "comes_along", [], null));
      } else if (target === "buzz") {
        items.push(
          hasDescription
            ? settingItem("Title", "stays_behind", ["no_place"], "Buzz has one description field and used the description instead.")
            : settingItem("Title", "comes_along", [], "Used as the Buzz persona description."),
        );
      } else {
        items.push(settingItem("Title", "stays_behind", ["no_place"], "A restore to OpenClaw does not write a separate title setting."));
      }
    }

    // Theme
    if (hasTheme) {
      if (target === "openbot_convert" || target === "openbot_record") {
        if (hasTitle) {
          items.push(
            settingItem("Theme", "stays_behind", ["no_place"], "OpenBot used the title instead of the theme."),
          );
        } else if (outcome.title_shortened) {
          items.push(
            settingItem("Theme", "changes", ["shortened"], "Used as the OpenBot title and shortened to fit OpenBot's limit."),
          );
        } else {
          items.push(settingItem("Theme", "comes_along", [], "Used as the OpenBot title."));
        }
      } else if (target === "buzz") {
        items.push(
          hasDescription || hasTitle
            ? settingItem("Theme", "stays_behind", ["no_place"], "Buzz has one description field and used another value instead.")
            : settingItem("Theme", "comes_along", [], "Used as the Buzz persona description."),
        );
      } else {
        items.push(
          openClawIdentityOverride
            ? settingItem("Theme", "changes", ["set_again"], openClawOverrideNote)
            : settingItem(
                "Theme",
                "comes_along",
                [],
                outcome.openclaw_has_identity_md === false
                  ? "Written into a generated IDENTITY.md file."
                  : "Carried in IDENTITY.md.",
              ),
        );
      }
    }

    // Description
    if (hasDescription) {
      if (target === "openbot_convert") {
        items.push(
          outcome.description_moved
            ? settingItem(
                "Description",
                "changes",
                ["too_long"],
                "Too long for OpenBot's description field; moved into workspace/AGENTS.md.",
              )
            : settingItem("Description", "comes_along", [], null),
        );
      } else if (target === "openbot_record") {
        items.push(settingItem("Description", "comes_along", [], null));
      } else if (target === "buzz") {
        items.push(settingItem("Description", "comes_along", [], "Used as the Buzz persona description."));
      } else {
        items.push(settingItem("Description", "stays_behind", ["no_place"], "A restore to OpenClaw does not write a separate description setting."));
      }
    }

    // Emoji
    if (hasText(agent.emoji)) {
      if (target === "openclaw") {
        items.push(
          openClawIdentityOverride
            ? settingItem("Emoji", "changes", ["set_again"], openClawOverrideNote)
            : settingItem(
                "Emoji",
                "comes_along",
                [],
                outcome.openclaw_has_identity_md === false
                  ? "Written into a generated IDENTITY.md file."
                  : "Carried in IDENTITY.md.",
              ),
        );
      } else if (target === "buzz") {
        items.push(settingItem("Emoji", "stays_behind", ["no_place"], "Buzz has no emoji field."));
      } else {
        items.push(settingItem("Emoji", "stays_behind", ["no_place"], "OpenBot has no emoji field."));
      }
    }

    // Model + provider combined as one item
    if (hasModel || hasProvider) {
      if (target === "openbot_convert") {
        items.push(
          settingItem(
            "Model",
            "changes",
            ["set_again"],
            "OpenBot starts with its default model; choose the model after the import.",
          ),
        );
      } else if (target === "openbot_record") {
        items.push(
          outcome.record_has_model
            ? settingItem("Model", "comes_along", [], null)
            : settingItem(
                "Model",
                "changes",
                ["set_again"],
                "The agent record names no model; choose the model in OpenBot after the import.",
              ),
        );
      } else if (target === "buzz") {
        items.push(
          settingItem(
            "Model",
            "comes_along",
            [],
            hasProvider
              ? "Model and provider are written to the Buzz persona profile."
              : "Model is written to the Buzz persona profile.",
          ),
        );
      } else {
        items.push(
          settingItem("Model", "stays_behind", ["no_place"], "A restore to OpenClaw never writes openclaw.json."),
        );
      }
    }

    // Runtime hint
    if (hasText(agent.runtime_hint)) {
      if (target === "buzz") {
        items.push(settingItem("Runtime", "comes_along", [], "Runtime hint is written to the Buzz persona profile."));
      } else if (target === "openclaw") {
        items.push(settingItem("Runtime", "stays_behind", ["no_place"], "A restore to OpenClaw does not write openclaw.json."));
      } else {
        items.push(settingItem("Runtime", "stays_behind", ["no_place"], "OpenBot does not import this runtime hint."));
      }
    }

    // Skill allowlist
    if (Array.isArray(agent.skill_allowlist) && agent.skill_allowlist.length > 0) {
      items.push(
        settingItem(
          "Skill allowlist",
          "stays_behind",
          ["no_place"],
          target === "openclaw"
            ? "A restore to OpenClaw never writes openclaw.json."
            : `${target === "buzz" ? "Buzz" : "OpenBot"} does not import this skill allowlist.`,
        ),
      );
    }

    // Buzz identity / relay metadata
    if (hasText(agent.buzz_npub)) {
      items.push(
        settingItem("Buzz public key", "stays_behind", ["no_place"], "The target does not import a Buzz public key."),
      );
    }
    if (hasText(agent.buzz_relay_url)) {
      items.push(
        settingItem("Buzz relay URL", "stays_behind", ["no_place"], "The target does not import a Buzz relay URL."),
      );
    }

    // Plugins, MCP servers, channels
    const plugins = agent.declared_plugins ?? [];
    for (const plugin of plugins) {
      if (!hasText(plugin)) continue;
      items.push(settingItem(plugin, "stays_behind", ["no_place"], connectionNote(sourceRuntime, target, "plugin"), "connection"));
    }

    const mcpNames = new Set<string>();
    for (const srv of agent.declared_mcp_servers ?? []) {
      if (hasText(srv)) mcpNames.add(srv.trim());
    }
    if (target === "buzz" && outcome.mcp_server_names) {
      for (const srv of outcome.mcp_server_names) {
        if (hasText(srv)) mcpNames.add(srv.trim());
      }
    }
    for (const srv of mcpNames) {
      if (target === "buzz") {
        items.push(
          settingItem(
            srv,
            "changes",
            ["set_again"],
            outcome.buzz_target_mode === "relay"
              ? "Server definition without passwords; reconnect credentials in Buzz."
              : "Server definition kept in .mcp.json without passwords; reconnect credentials in Buzz.",
            "connection",
          ),
        );
      } else {
        items.push(settingItem(srv, "stays_behind", ["no_place"], connectionNote(sourceRuntime, target, "MCP server"), "connection"));
      }
    }

    const channels = agent.channel_types ?? [];
    for (const ch of channels) {
      if (!hasText(ch)) continue;
      items.push(settingItem(ch, "stays_behind", ["no_place"], connectionNote(sourceRuntime, target, "channel"), "connection"));
    }
  }

  // OpenBot access limits (always shown for OpenBot targets).
  if (outcome.include_access_limits || target === "openbot_convert" || target === "openbot_record") {
    const filled = outcome.filled_limits ?? [];
    if (target === "openbot_record" && filled.length === 0) {
      items.push(settingItem("Access limits", "comes_along", [], null));
    } else if (filled.length > 0) {
      items.push(
        settingItem(
          "Access limits",
          "changes",
          ["set_again"],
          `The strictest values are set for limits that the copy does not hold: ${filled.join(", ")}.`,
        ),
      );
    } else if (target === "openbot_convert") {
      items.push(
        settingItem(
          "Access limits",
          "changes",
          ["set_again"],
          "The strictest values are set because this copy does not record OpenBot limits.",
        ),
      );
    }
  }

  // Extra non-schema keys on `agent` (never include their values).
  if (!dropped) {
    const rawAgent = agent as unknown as Record<string, unknown>;
    for (const key of Object.keys(rawAgent).sort()) {
      if (KNOWN_AGENT_KEYS.has(key)) continue;
      if (isEmptySetting(rawAgent[key])) continue;
      const label = extraKeyPlainWords(key);
      if (target === "buzz" && (key === "buzz_mcp_servers" || key === "mcp_servers")) {
        items.push(
          settingItem(
            label,
            "changes",
            ["set_again"],
            "Server definitions kept without passwords; reconnect credentials in Buzz.",
          ),
        );
      } else if (target === "buzz" && (key === "buzz_persona_config" || key === "buzz_nip_ap")) {
        items.push(
          settingItem(label, "comes_along", [], "Carried in the Buzz persona output where supported."),
        );
      } else {
        items.push(
          settingItem(
            label,
            "stays_behind",
            ["no_place"],
            "The target does not import this setting.",
          ),
        );
      }
    }
  }

  return items;
}
