/** /request-access: the form, the code step and the last screens. */
import "@testing-library/jest-dom/vitest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import RequestAccessPage from "../page";

const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
let answers: Array<{ status: number; body: object } | Error> = [];

beforeEach(() => {
  calls.length = 0;
  answers = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(init.body as string) });
    const a = answers.shift() ?? { status: 200, body: { ok: true } };
    if (a instanceof Error) throw a;
    return new Response(JSON.stringify(a.body), { status: a.status });
  });
  render(<RequestAccessPage />);
});

const type = (label: RegExp | string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
function fill() {
  type("First name", "Zelda");
  type("Last name", "Quux");
  type("Email", "zelda@beta.test");
  type("Mobile number", "312 555 0142");
  type("What do you want to build?", "Llamas");
  type("Which AI tool do you use?", "Claude");
  fireEvent.click(screen.getByLabelText("I'm 18 or older"));
  fireEvent.click(screen.getByLabelText(/^I agree/));
}
async function continueToCode() {
  click("Continue");
  fireEvent.change(await screen.findByLabelText("Code"), { target: { value: "123456" } });
}
async function toCode() {
  fill();
  await continueToCode();
}
/** Sends the filled form and its code. */
async function submitted() {
  await continueToCode();
  answers = [{ status: 200, body: { status: "received" } }];
  click("Verify");
  await screen.findByRole("heading", { name: "Request received" });
}

describe("/request-access", () => {
  it("has no box ticked, US preselected, and links to the terms and the privacy policy", () => {
    const boxes = screen.getAllByRole("checkbox");
    expect(boxes).toHaveLength(3);
    for (const box of boxes) expect(box).not.toBeChecked();
    expect(screen.getByLabelText("Country code")).toHaveValue("US");
    expect(screen.getByRole("link", { name: "Terms" })).toHaveAttribute("href", "https://utir.dev/terms");
    expect(screen.getByRole("link", { name: "Privacy Policy" })).toHaveAttribute("href", "https://utir.dev/privacy");
  });

  it("offers exactly two countries and says so once", () => {
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["United States (+1)", "India (+91)"]);
    expect(screen.getAllByText("The beta is available in the United States and India.")).toHaveLength(1);
  });

  it("the prefix and the placeholder change with the country, and screen readers get the prefix", () => {
    const phone = screen.getByLabelText("Mobile number");
    expect(phone).toHaveAccessibleDescription(/^\+1 The beta is available/);
    expect(phone).toHaveAttribute("placeholder", "(201) 555-0123");
    type("Country code", "IN");
    expect(phone).toHaveAccessibleDescription(/^\+91 The beta is available/);
    expect(phone).toHaveAttribute("placeholder", "98765 43210");
  });

  it.each([
    ["US", "312 555 0142", "312 555 0142"],
    ["US", "+1 312 555 0142", "312 555 0142"],
    ["US", "1 312 555 0142", "312 555 0142"],
    ["US", "+13125550142", "3125550142"],
    ["IN", "98765 43210", "98765 43210"],
    ["IN", "+91 98765 43210", "98765 43210"],
    ["IN", "919876543210", "9876543210"],
    ["IN", "91234 56789", "91234 56789"], // starts with 91, but that is not the code
  ])("%s: %s is accepted and shown without a second code", async (country, typed, shown) => {
    fill();
    type("Country code", country);
    type("Mobile number", typed);
    expect(screen.getByLabelText("Mobile number")).toHaveValue(shown);
    await submitted();
    expect(calls[1].body).toMatchObject({ phone: shown, phone_country: country });
  });

  it("a code typed before the country is chosen is not doubled either", () => {
    type("Mobile number", "+91 98765 43210");
    type("Country code", "IN");
    expect(screen.getByLabelText("Mobile number")).toHaveValue("98765 43210");
  });

  it.each(["+44 20 7946 0018", "+1 416 555 0123", "416 555 0123"])("%s is refused before a code is sent", async (number) => {
    fill();
    type("Mobile number", number);
    click("Continue");
    expect(await screen.findByText("The beta is not available in this country yet.")).toBeInTheDocument();
    expect(calls).toEqual([]);
  });

  it("shows the same message when the server refuses the country", async () => {
    await toCode();
    answers = [{ status: 400, body: { error: "country_not_available", fields: ["phone"], message: "RAW" } }];
    click("Verify");
    expect(await screen.findByText("The beta is not available in this country yet.")).toBeInTheDocument();
    expect(screen.getByLabelText("First name")).toHaveValue("Zelda");
  });

  it("shows an error next to each field and sends nothing", async () => {
    click("Continue");
    await waitFor(() => expect(screen.getAllByRole("alert")).toHaveLength(8));
    for (const label of ["First name", "Last name", "Email", "Mobile number", "What do you want to build?", "Which AI tool do you use?", "I'm 18 or older", /^I agree/]) {
      const field = screen.getByLabelText(label);
      expect(field).toHaveAttribute("aria-invalid", "true");
      expect(document.getElementById(field.getAttribute("aria-describedby")!.split(" ").at(-1)!)).toHaveAttribute("role", "alert");
    }
    expect(calls).toEqual([]);
  });

  it("checks the number for the chosen country and keeps what was typed", async () => {
    fill();
    fireEvent.change(screen.getByLabelText("Country code"), { target: { value: "IN" } });
    click("Continue");
    expect(await screen.findByText("Enter a valid mobile number for this country.")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByLabelText("Mobile number")).toHaveFocus());
    expect(screen.getByLabelText("First name")).toHaveValue("Zelda");
    expect(screen.getByLabelText("Mobile number")).toHaveValue("312 555 0142");
    expect(screen.getByLabelText("I'm 18 or older")).toBeChecked();
    expect(calls).toEqual([]);
  });

  it("form, code, received; contact consent is only sent when ticked", async () => {
    await toCode();
    expect(calls[0].url).toMatch(/\/v1\/beta\/code$/);
    expect(calls[0].body).toEqual({ email: "zelda@beta.test", contact_url: "" });
    answers = [{ status: 200, body: { status: "received" } }];
    click("Verify");
    expect(await screen.findByRole("heading", { name: "Request received" })).toBeInTheDocument();
    expect(calls[1].url).toMatch(/\/v1\/beta\/requests$/);
    expect(calls[1].body).toMatchObject({ code: "123456", phone: "312 555 0142", phone_country: "US", age_confirmed: true, terms_accepted: true, contact_consent: false });
  });

  it("an approved person is sent to sign-in", async () => {
    await toCode();
    answers = [{ status: 200, body: { status: "approved" } }];
    click("Verify");
    expect(await screen.findByRole("link", { name: "Sign in" })).toHaveAttribute("href", "/sign-in");
  });

  it.each([
    [{ status: 400, body: { error: "invalid_code", message: "RAW" } }, "That code is not right. Check it and try again."],
    [{ status: 400, body: { error: "code_expired", message: "RAW" } }, "This code no longer works. Request a new one."],
    [{ status: 429, body: { error: "too_many_requests", message: "RAW" } }, "Too many attempts. Wait a while, then try again."],
    [{ status: 500, body: { error: "RAW" } }, "Something went wrong. Please try again."],
    [new Error("RAW"), "Could not reach Utir. Check your connection and try again."],
  ])("code step: plain error %#", async (answer, text) => {
    await toCode();
    answers = [answer];
    click("Verify");
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.queryByText(/RAW/)).toBeNull();
    expect(screen.getByLabelText("Code")).toHaveValue("123456");
  });

  it("a field the server refuses is marked in the form, with everything still typed", async () => {
    await toCode();
    answers = [{ status: 400, body: { error: "validation_error", fields: ["phone"] } }];
    click("Verify");
    expect(await screen.findByText("Enter a valid mobile number for this country.")).toBeInTheDocument();
    expect(screen.getByLabelText("What do you want to build?")).toHaveValue("Llamas");
  });

  it("the honeypot is hidden from people", () => {
    const trap = document.getElementById("contact_url")!;
    expect(trap).toHaveAttribute("tabindex", "-1");
    expect(trap.closest("[aria-hidden=true]")).not.toBeNull();
  });
});
