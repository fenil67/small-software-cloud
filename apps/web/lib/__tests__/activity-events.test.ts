/**
 * Tests for activity-events.ts
 *
 * M1 kill (appName): "uses app_name when present" — appName() must check e.app_name first
 * M2 kill (appName): "uses metadata.app_name as legacy fallback" — fallback chain must be ordered
 * M3 kill (appName): "uses 8-char short id when both are missing" — must not expose full UUID
 */

import { describe, it, expect } from "vitest";
import { EVENT_META, getEventMeta, CHIP_EVENT_TYPES } from "../activity-events";
import type { ActivityEventFields } from "../activity-events";
import activityFixture from "./fixtures/activity.json";
import type { ActivityListResponse } from "../api-types";

// ── Helper: build a minimal ActivityEventFields ────────────────────────────────

function makeEvent(overrides: Partial<ActivityEventFields>): ActivityEventFields {
  return {
    event_type: "app.visit",
    actor_email: null,
    actor_type: "user",
    target_id: null,
    app_id: null,
    app_name: null,
    metadata: {},
    ...overrides,
  };
}

// ── appName() — tested via sentence() ─────────────────────────────────────────

describe("appName()", () => {
  it("uses app_name when present (M1 kill: check app_name first)", () => {
    const e = makeEvent({
      app_name: "Live App",
      app_id: "12345678-0000-0000-0000-000000000000",
      metadata: { app_name: "Should Not Use This" },
    });
    const sentence = EVENT_META["app.visit"].sentence(e);
    expect(sentence).toContain("Live App");
    expect(sentence).not.toContain("12345678"); // must not fall back to UUID
    expect(sentence).not.toContain("Should Not Use This");
  });

  it("uses metadata.app_name as legacy fallback when app_name is null (M2 kill)", () => {
    const e = makeEvent({
      app_name: null,
      app_id: "12345678-0000-0000-0000-000000000000",
      metadata: { app_name: "Legacy App Name" },
    });
    const sentence = EVENT_META["app.visit"].sentence(e);
    expect(sentence).toContain("Legacy App Name");
    expect(sentence).not.toContain("12345678");
  });

  it("uses 8-char short id when both app_name and metadata.app_name are missing (M3 kill)", () => {
    const e = makeEvent({
      app_name: null,
      app_id: "abcdef12-0000-0000-0000-000000000000",
      metadata: {},
    });
    const sentence = EVENT_META["app.visit"].sentence(e);
    // Should show short id (first 8 chars), not the full UUID
    expect(sentence).toContain("abcdef12");
    expect(sentence).not.toContain("abcdef12-0000"); // full UUID must not appear
  });

  it("shows the full '(deleted)' suffix as given from app_name", () => {
    const e = makeEvent({
      app_name: "Gone App (deleted)",
      app_id: "12345678-0000-0000-0000-000000000000",
      metadata: {},
    });
    const sentence = EVENT_META["app.visit"].sentence(e);
    expect(sentence).toContain("Gone App (deleted)");
  });

  it("falls back to 'an app' when app_id is also null", () => {
    const e = makeEvent({ app_name: null, app_id: null, metadata: {} });
    const sentence = EVENT_META["app.visit"].sentence(e);
    expect(sentence).toContain("an app");
  });
});

// ── member event sentences ────────────────────────────────────────────────────

describe("member event sentences", () => {
  it("member.invited includes invitee email and role label", () => {
    const e = makeEvent({
      event_type: "member.invited",
      actor_email: "admin@example.com",
      metadata: { invitee_email: "user@example.com", role: "org:member" },
    });
    const sentence = EVENT_META["member.invited"].sentence(e);
    expect(sentence).toContain("admin@example.com");
    expect(sentence).toContain("user@example.com");
    expect(sentence).toContain("Member");
  });

  it("member.invited shows Admin role label for org:admin", () => {
    const e = makeEvent({
      event_type: "member.invited",
      actor_email: "admin@example.com",
      metadata: { invitee_email: "boss@example.com", role: "org:admin" },
    });
    const sentence = EVENT_META["member.invited"].sentence(e);
    expect(sentence).toContain("Admin");
    expect(sentence).not.toContain("org:admin");
  });

  it("member.invitation_revoked includes invitee email", () => {
    const e = makeEvent({
      event_type: "member.invitation_revoked",
      actor_email: "admin@example.com",
      metadata: { invitee_email: "user@example.com" },
    });
    const sentence = EVENT_META["member.invitation_revoked"].sentence(e);
    expect(sentence).toContain("admin@example.com");
    expect(sentence).toContain("user@example.com");
  });

  it("member.role_changed includes new role label", () => {
    const e = makeEvent({
      event_type: "member.role_changed",
      actor_email: "admin@example.com",
      metadata: { old_role: "org:member", new_role: "org:admin" },
    });
    const sentence = EVENT_META["member.role_changed"].sentence(e);
    expect(sentence).toContain("admin@example.com");
    expect(sentence).toContain("Admin");
    expect(sentence).not.toContain("org:admin");
  });

  it("member.removed includes actor", () => {
    const e = makeEvent({
      event_type: "member.removed",
      actor_email: "admin@example.com",
      metadata: { removed_role: "org:member" },
    });
    const sentence = EVENT_META["member.removed"].sentence(e);
    expect(sentence).toContain("admin@example.com");
    expect(sentence).toContain("workspace");
  });

  it("member.left includes actor", () => {
    const e = makeEvent({
      event_type: "member.left",
      actor_email: "user@example.com",
      metadata: { left_role: "org:member" },
    });
    const sentence = EVENT_META["member.left"].sentence(e);
    expect(sentence).toContain("user@example.com");
    expect(sentence).toContain("left");
  });

  it("all 5 member event types are present in EVENT_META", () => {
    const events = ["member.invited", "member.invitation_revoked", "member.role_changed", "member.removed", "member.left"];
    for (const ev of events) {
      expect(EVENT_META[ev]).toBeDefined();
      expect(EVENT_META[ev].chip).toBe("People");
    }
  });
});

// ── env.set / env.unset sentences ────────────────────────────────────────────

describe("env event sentences", () => {
  it("env.set includes variable name and app name", () => {
    const e = makeEvent({
      event_type: "env.set",
      actor_email: "dev@example.com",
      app_name: "my-app",
      metadata: { name: "VITE_API_URL" },
    });
    const sentence = EVENT_META["env.set"].sentence(e);
    expect(sentence).toContain("dev@example.com");
    expect(sentence).toContain("VITE_API_URL");
    expect(sentence).toContain("my-app");
  });

  it("env.set never mentions the value (value is not in metadata)", () => {
    // Prove that even if a value were somehow present in metadata, the sentence
    // only reads metadata.name, not any other key.
    const e = makeEvent({
      event_type: "env.set",
      actor_email: "dev@example.com",
      app_name: "my-app",
      metadata: { name: "SECRET", value: "super-secret-token" },
    });
    const sentence = EVENT_META["env.set"].sentence(e);
    expect(sentence).not.toContain("super-secret-token");
    expect(sentence).toContain("SECRET");
  });

  it("env.unset includes variable name and app name", () => {
    const e = makeEvent({
      event_type: "env.unset",
      actor_email: "dev@example.com",
      app_name: "my-app",
      metadata: { name: "OLD_VAR" },
    });
    const sentence = EVENT_META["env.unset"].sentence(e);
    expect(sentence).toContain("dev@example.com");
    expect(sentence).toContain("OLD_VAR");
    expect(sentence).toContain("my-app");
  });

  it("env.set and env.unset are under the Admin chip", () => {
    expect(EVENT_META["env.set"].chip).toBe("Admin");
    expect(EVENT_META["env.unset"].chip).toBe("Admin");
  });
});

// ── API key actor display ─────────────────────────────────────────────────────

describe("actor display for API key actors", () => {
  it("shows email and key name when actor_type=api_key and metadata.key_name is set", () => {
    const e = makeEvent({
      event_type: "deploy.succeeded",
      actor_email: "fenil@example.com",
      actor_type: "api_key",
      app_name: "interview-scorecard",
      metadata: { key_name: "laptop" },
    });
    const sentence = EVENT_META["deploy.succeeded"].sentence(e);
    expect(sentence).toContain("fenil@example.com");
    expect(sentence).toContain("key: laptop");
    expect(sentence).toContain("interview-scorecard");
  });

  it("shows only email when actor_type=api_key but no metadata.key_name", () => {
    const e = makeEvent({
      event_type: "deploy.succeeded",
      actor_email: "fenil@example.com",
      actor_type: "api_key",
      app_name: "my-app",
      metadata: {},
    });
    const sentence = EVENT_META["deploy.succeeded"].sentence(e);
    expect(sentence).toContain("fenil@example.com");
    expect(sentence).not.toContain("key:");
  });

  it("shows 'A team member' fallback when actor_email is null", () => {
    const e = makeEvent({
      event_type: "deploy.succeeded",
      actor_email: null,
      app_name: "my-app",
      metadata: {},
    });
    const sentence = EVENT_META["deploy.succeeded"].sentence(e);
    expect(sentence).toContain("A team member");
    expect(sentence).not.toContain("Someone");
  });
});

// ── clerk.membership_created workspace name ───────────────────────────────────

describe("clerk.membership_created sentence", () => {
  it("shows org_name from metadata when available", () => {
    const e = makeEvent({
      event_type: "clerk.membership_created",
      actor_email: "user@example.com",
      metadata: { org_name: "Acme Corp" },
    });
    const sentence = EVENT_META["clerk.membership_created"].sentence(e);
    expect(sentence).toContain("user@example.com");
    expect(sentence).toContain("Acme Corp");
  });

  it("falls back to 'a workspace' when org_name is absent", () => {
    const e = makeEvent({
      event_type: "clerk.membership_created",
      actor_email: "user@example.com",
      metadata: {},
    });
    const sentence = EVENT_META["clerk.membership_created"].sentence(e);
    expect(sentence).toContain("a workspace");
    expect(sentence).not.toContain("undefined");
  });
});

// ── getEventMeta fallback ─────────────────────────────────────────────────────

describe("getEventMeta generic fallback", () => {
  it("returns a readable label for a known event type", () => {
    const meta = getEventMeta("env.set");
    expect(meta.label).toBe("Env var");
    expect(meta.chip).toBe("Admin");
  });

  it("returns a readable label for an unknown event type", () => {
    const meta = getEventMeta("future.thing_happened");
    expect(meta).toBeDefined();
    expect(typeof meta.label).toBe("string");
    expect(meta.label).not.toBe("future.thing_happened"); // must not be raw code
  });

  it("unknown event type sentence never shows raw code", () => {
    const e = makeEvent({ event_type: "future.thing_happened", actor_email: "x@example.com" });
    const meta = getEventMeta("future.thing_happened");
    const sentence = meta.sentence(e);
    expect(sentence).not.toContain("future.thing_happened");
    expect(typeof sentence).toBe("string");
    expect(sentence.length).toBeGreaterThan(0);
  });

  it("admin.activity_searched is not in CHIP_EVENT_TYPES Admin array", () => {
    expect(CHIP_EVENT_TYPES["Admin"]).not.toContain("admin.activity_searched");
  });
});

// ── email.invite_* sentence distinctions ─────────────────────────────────────

describe("email invite sentence distinctions", () => {
  it("email.invite_sent with workspace_invite_id → workspace wording", () => {
    const e = makeEvent({
      event_type: "email.invite_sent",
      target_id: "user@example.com",
      app_id: null,
      app_name: null,
      metadata: { workspace_invite_id: "some-uuid" },
    });
    const sentence = EVENT_META["email.invite_sent"].sentence(e);
    expect(sentence).toContain("Workspace invitation email sent to");
    expect(sentence).toContain("user@example.com");
    expect(sentence).not.toContain("for an app");
    expect(sentence).not.toContain("Invite email");
  });

  it("email.invite_sent without workspace_invite_id → app-share wording", () => {
    const e = makeEvent({
      event_type: "email.invite_sent",
      target_id: "user@example.com",
      app_id: "abc123",
      app_name: "my-app",
      metadata: {},
    });
    const sentence = EVENT_META["email.invite_sent"].sentence(e);
    expect(sentence).toContain("Invite email sent to");
    expect(sentence).toContain("user@example.com");
    expect(sentence).toContain("my-app");
    expect(sentence).not.toContain("Workspace invitation");
  });

  it("email.invite_queued with workspace_invite_id → workspace wording", () => {
    const e = makeEvent({
      event_type: "email.invite_queued",
      target_id: "user@example.com",
      app_id: null,
      app_name: null,
      metadata: { workspace_invite_id: "some-uuid" },
    });
    const sentence = EVENT_META["email.invite_queued"].sentence(e);
    expect(sentence).toContain("Workspace invitation email queued for");
    expect(sentence).not.toContain("Invite email");
  });

  it("email.invite_queued without workspace_invite_id → app-share wording", () => {
    const e = makeEvent({
      event_type: "email.invite_queued",
      target_id: "user@example.com",
      app_id: "abc123",
      app_name: "my-app",
      metadata: {},
    });
    const sentence = EVENT_META["email.invite_queued"].sentence(e);
    expect(sentence).toContain("Invite email queued for");
    expect(sentence).toContain("my-app");
    expect(sentence).not.toContain("Workspace invitation");
  });

  it("email.invite_failed with workspace_invite_id → workspace wording", () => {
    const e = makeEvent({
      event_type: "email.invite_failed",
      target_id: "user@example.com",
      app_id: null,
      app_name: null,
      metadata: { workspace_invite_id: "some-uuid", error: "send_failed", attempts: 3 },
    });
    const sentence = EVENT_META["email.invite_failed"].sentence(e);
    expect(sentence).toContain("Workspace invitation email to");
    expect(sentence).toContain("user@example.com");
    expect(sentence).not.toContain("Invite email");
  });

  it("email.invite_failed without workspace_invite_id → app-share wording", () => {
    const e = makeEvent({
      event_type: "email.invite_failed",
      target_id: "user@example.com",
      app_id: "abc123",
      app_name: "my-app",
      metadata: { error: "send_failed" },
    });
    const sentence = EVENT_META["email.invite_failed"].sentence(e);
    expect(sentence).toContain("Invite email to");
    expect(sentence).toContain("my-app");
    expect(sentence).not.toContain("Workspace invitation");
  });
});

// ── activity.json fixture contract ────────────────────────────────────────────

describe("activity fixture contract", () => {
  const fixture = activityFixture as ActivityListResponse;

  it("fixture has events array and next_cursor", () => {
    expect(Array.isArray(fixture.events)).toBe(true);
    expect("next_cursor" in fixture).toBe(true);
  });

  it("live-app event has app_name='Live App'", () => {
    const ev = fixture.events.find((e) => e.id === "11111111-0000-0000-0000-000000000001");
    expect(ev).toBeDefined();
    expect(ev!.app_name).toBe("Live App");
  });

  it("deleted-app event has app_name='Gone App (deleted)'", () => {
    const ev = fixture.events.find((e) => e.id === "11111111-0000-0000-0000-000000000002");
    expect(ev).toBeDefined();
    expect(ev!.app_name).toBe("Gone App (deleted)");
  });

  it("no-app event has app_name=null", () => {
    const ev = fixture.events.find((e) => e.id === "11111111-0000-0000-0000-000000000003");
    expect(ev).toBeDefined();
    expect(ev!.app_name).toBeNull();
  });
});
