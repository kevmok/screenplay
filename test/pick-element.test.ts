/**
 * Which element plain words pick, on the elements the demo app's views really list
 * (examples/demo-app, observed on 2026-12-01). A word that is neither in the name nor names the
 * role is a different element: "new project" sent before the New project button existed clicked
 * link "Projects". Plain words that match nothing that well must fail and name the closest.
 */
import { test } from "vitest";
import assert from "node:assert/strict";
import type { InventoryElement } from "../src/inventory.js";
import type { Observation } from "../src/observe.js";
import { pickElement, type Step } from "../src/runner/live.js";

const view = (elements: Array<[role: string, name: string]>): Observation =>
  ({
    url: "http://harbor.localhost/",
    title: "Harbor",
    behind: 0,
    fingerprint: "",
    elements: elements.map(([role, name], i): InventoryElement => ({
      handle: `@e${i}`,
      tag: "div",
      role,
      name,
      nameFrom: "contents",
      disabled: false,
      x: 0,
      y: i * 40,
      width: 100,
      height: 30,
    })),
  }) as unknown as Observation;

const DASHBOARD = view([
  ["link", "Acme Inc"],
  ["link", "Projects"],
  ["textbox", "Search projects"],
  ["button", "Switch team"],
  ["heading", "dashboard"],
  ["button", "Visit"],
  ["button", "Redeploy"],
  ["button", "Project settings"],
  ["heading", "Production"],
  ["link", "dashboard-acme.harbor.app"],
  ["status", "Ready. Deployed in 26.8s"],
  ["heading", "Build results"],
  ["heading", "Preview deployments"],
  ["button", "Promote dark-mode"],
  ["button", "Promote chart-tooltips"],
  ["link", "Projects"],
  ["link", "Deployments"],
  ["link", "Domains"],
  ["link", "Usage"],
  ["group", "Production status"],
  ["group", "Live deployment"],
  ["progressbar", "Build progress"],
  ["group", "Build results"],
]);

const PROJECTS = view([
  ["link", "Acme Inc"],
  ["textbox", "Search projects"],
  ["button", "Switch team"],
  ["heading", "Projects"],
  ["button", "New project"],
  ["link", "A docs acme/docs Ready 2 hours ago main"],
  ["link", "N dashboard acme/dashboard Ready 5 hours ago main"],
  ["link", "V api-gateway acme/api-gateway Ready Yesterday main"],
  ["heading", "Recent deploys"],
  ["link", "Projects"],
  ["link", "Deployments"],
  ["link", "Domains"],
  ["link", "Usage"],
]);

const NEW_PROJECT = view([
  ["heading", "New project"],
  ["textbox", "Project name"],
  ["combobox", "Repository"],
  ["button", "Cancel"],
  ["button", "Create project"],
  ["dialog", "New project"],
]);

const picked = (obs: Observation, query: string, verb: Step["verb"] = "click", role?: string) => {
  const p = pickElement(obs, query, verb, { role });
  return p ? `${p.el.role} ${p.el.name}` : null;
};

test("plain words find the element by its name in any case, by part of a word, and past a role word", () => {
  const cases: Array<[Observation, string, Step["verb"], string]> = [
    [PROJECTS, "new project", "click", "button New project"],
    [PROJECTS, "NEW PROJECT", "click", "button New project"],
    [PROJECTS, "new proj", "click", "button New project"],
    [PROJECTS, "the new project button", "click", "button New project"],
    [PROJECTS, "api gateway", "click", "link V api-gateway acme/api-gateway Ready Yesterday main"],
    [DASHBOARD, "redeploy", "click", "button Redeploy"],
    [DASHBOARD, "the redeploy button", "click", "button Redeploy"],
    [DASHBOARD, "promote dark", "click", "button Promote dark-mode"],
    [DASHBOARD, "dark mode", "click", "button Promote dark-mode"],
    [DASHBOARD, "settings", "click", "button Project settings"],
    [DASHBOARD, "project settings button", "click", "button Project settings"],
    [DASHBOARD, "deploy", "click", "link Deployments"],
    [DASHBOARD, "usage link", "click", "link Usage"],
    [DASHBOARD, "live deployment", "zoom", "group Live deployment"],
    // A role:name whose role is not one the explicit form knows is plain words, the role a word of them.
    [DASHBOARD, "group:Live deployment", "zoom", "group Live deployment"],
    [DASHBOARD, "search", "type", "textbox Search projects"],
    [NEW_PROJECT, "create", "click", "button Create project"],
    [NEW_PROJECT, "the create button", "click", "button Create project"],
    [NEW_PROJECT, "project name", "type", "textbox Project name"],
    [NEW_PROJECT, "the name field", "type", "textbox Project name"],
    [NEW_PROJECT, "repository dropdown", "click", "combobox Repository"],
  ];
  for (const [obs, query, verb, want] of cases)
    assert.equal(picked(obs, query, verb), want, `${verb} ${JSON.stringify(query)}`);
});

test("plain words with a word the element's name lacks pick nothing, however much of the rest matches", () => {
  const cases: Array<[Observation, string, Step["verb"]]> = [
    // The bug: sent before the New project button existed, it clicked link "Projects".
    [DASHBOARD, "new project", "click"],
    [DASHBOARD, "delete project", "click"],
    [DASHBOARD, "deploy now", "click"],
    [DASHBOARD, "a new button", "click"],
    [PROJECTS, "create project", "click"],
    [PROJECTS, "delete docs", "click"],
    [NEW_PROJECT, "project description", "type"],
    [NEW_PROJECT, "create new project", "click"],
    // A role word alone names no element.
    [NEW_PROJECT, "the button", "click"],
  ];
  for (const [obs, query, verb] of cases)
    assert.equal(picked(obs, query, verb), null, `${verb} ${JSON.stringify(query)}`);
});
