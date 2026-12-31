"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { SignUpLink } from "@/components/CookieConsent";
import GuestList from "./GuestList";
import type { DoorScene } from "./door-scene";
import { clamp, LAST, PEOPLE, textOpacity } from "./steps";

/** Must be the same query as in home.css: without it the steps are a plain list with pictures. */
const PINNED = "(scripting: enabled) and (prefers-reduced-motion: no-preference)";
const isPinned = () => Boolean(window.matchMedia?.(PINNED).matches);

interface Step {
  title: string;
  text: ReactNode;
  extra?: "say" | "list" | "try";
}
const STEPS: Step[] = [
  { title: "It starts with an app you made.", text: "A stock count for a café. A page for one client. A planner for the family. You built it with Claude or Cursor, or by hand, and it runs on your laptop." },
  { title: "Ask your AI to put it online.", text: "Say it in plain words, or run one command. Utir builds the app and starts it on a machine of its own. So far, you are the only one who can open it.", extra: "say" },
  { title: "Write your guest list.", text: "Add people by email. Utir sends each of them the link.", extra: "list" },
  { title: "Lee isn’t on the list.", text: "Somebody forwarded Lee the link. It doesn’t help. Utir checks the list before anything reaches your app, so this page is all Lee gets." },
  { title: "Maya is.", text: "She types the six digits from her email and she’s in. No account to create, no password to remember. Each code works once and expires after ten minutes." },
  { title: "Change the list any time.", text: "Take someone off, and the next page they open is the sign-in page, within about a minute. Try it.", extra: "try" },
];

export default function DoorStory({ requestUrl }: { requestUrl: string }) {
  const story = useRef<HTMLElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const tags = useRef<HTMLDivElement>(null);
  const scene = useRef<DoorScene | null>(null);
  const [step, setStep] = useState(0);
  const [mode, setMode] = useState<"loading" | "3d" | "pictures">("loading");
  const [guests, setGuests] = useState([true, true, false]);

  useEffect(() => {
    const el = story.current;
    const view = canvas.current;
    if (!el || !view || !isPinned()) return;

    const texts = [...el.querySelectorAll<HTMLElement>(".story-step")];
    const progress = () => clamp(-el.getBoundingClientRect().top / Math.max(1, el.offsetHeight - window.innerHeight)) * LAST;
    let waiting = 0;
    let gone = false;

    const update = () => {
      waiting = 0;
      const p = progress();
      texts.forEach((text, i) => {
        text.style.opacity = String(textOpacity(p, i));
        text.style.setProperty("--shift", String(i - p));
      });
      setStep(Math.round(p));
      scene.current?.setProgress(p);
    };
    const onScroll = () => {
      waiting ||= requestAnimationFrame(update);
    };
    const onPointer = (e: PointerEvent) => {
      if (e.pointerType === "mouse") scene.current?.setPointer((e.clientX / window.innerWidth) * 2 - 1, (e.clientY / window.innerHeight) * 2 - 1);
    };
    const showPictures = () => {
      scene.current?.dispose();
      scene.current = null;
      if (!gone) setMode("pictures");
    };
    const start = async () => {
      const { connection } = navigator as Navigator & { connection?: { saveData?: boolean } };
      if (connection?.saveData) return showPictures();
      try {
        const font = getComputedStyle(document.body).fontFamily;
        const { createDoorScene } = await import("./door-scene");
        // Only our own font: loading the fallback font fails on devices that don't have it.
        await document.fonts.load(`500 20px ${font.split(",")[0]}`).catch(() => undefined);
        if (gone) return;
        const p = progress();
        scene.current = createDoorScene({ canvas: view, tags: [...(tags.current?.children ?? [])] as HTMLElement[], font, opening: p < 0.2 });
        scene.current.setProgress(p, p >= 0.2);
        await scene.current.ready;
        if (!gone && scene.current) setMode("3d");
      } catch {
        showPictures(); // no WebGL, or the file did not load
      }
    };

    update();
    void start();
    const sizes = new ResizeObserver(() => {
      scene.current?.resize();
      onScroll();
    });
    sizes.observe(view);
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("pointermove", onPointer, { passive: true });
    view.addEventListener("webglcontextlost", showPictures);
    return () => {
      gone = true;
      cancelAnimationFrame(waiting);
      sizes.disconnect();
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("pointermove", onPointer);
      view.removeEventListener("webglcontextlost", showPictures);
      scene.current?.dispose();
      scene.current = null;
    };
  }, []);

  function goTo(i: number, behavior: ScrollBehavior) {
    const el = story.current;
    if (!el) return;
    if (!isPinned()) return el.querySelector(`#step-${i}`)?.scrollIntoView();
    window.scrollTo({ top: el.offsetTop + ((el.offsetHeight - window.innerHeight) * i) / LAST, behavior });
  }

  function change(person: number) {
    const next = guests.map((on, i) => (i === person ? !on : on));
    setGuests(next);
    scene.current?.setGuests(next);
  }

  return (
    <section
      ref={story}
      className="story"
      data-mode={mode}
      data-step={step}
      aria-label="How Utir works"
      // A link or button of a step that is faded out gets the focus: go to that step.
      onFocus={(e) => {
        const i = Number(e.target.closest<HTMLElement>("[data-i]")?.dataset.i ?? step);
        if (i !== step) goTo(i, "instant");
      }}
    >
      <div className="story-stage">
        <canvas ref={canvas} className="story-canvas" aria-hidden="true" />
        <div ref={tags} className="story-tags" aria-hidden="true">
          {PEOPLE.map((name, i) => (
            <span key={name}>{step > 0 ? name : i === 2 ? "Not on your list" : "On your list"}</span>
          ))}
        </div>

        <div className="story-step" data-i={0}>
          <div className="story-picture" aria-hidden="true" />
          <div className="story-text">
            <h1>
              You built the app. <span>You pick who gets&nbsp;in.</span>
            </h1>
            <p>
              Utir puts your app online behind a door. The people on your list
              sign in with a code sent to their email. Everyone else stays
              outside.
            </p>
            <div className="story-actions">
              <SignUpLink href={requestUrl} className="button">
                Request beta access
              </SignUpLink>
              <a
                href="#step-1"
                className="textlink"
                onClick={(e) => {
                  e.preventDefault();
                  goTo(1, "smooth");
                }}
              >
                See how it works
              </a>
            </div>
            <p className="story-note">Free during the beta, for people in the United States and India.</p>
          </div>
        </div>

        {STEPS.map(({ title, text, extra }, i) => (
          <div key={title} id={`step-${i + 1}`} className="story-step" data-i={i + 1}>
            <div className="story-picture" aria-hidden="true" />
            <div className="story-text">
              <h2>{title}</h2>
              <p>{text}</p>
              {extra === "say" && (
                <div className="say">
                  <p>Put this online with Utir.</p>
                  <code>npx @utir/ssc deploy .</code>
                </div>
              )}
              {extra === "list" && <GuestList inside={[true, true, false]} />}
              {extra === "try" && <GuestList inside={guests} onChange={change} />}
            </div>
          </div>
        ))}

        <div className="story-step story-end" data-i={LAST}>
          <div className="story-picture" aria-hidden="true" />
          <div className="story-text">
            <p>Turn the door over and you have our logo. The dot is somebody you let in.</p>
          </div>
        </div>

        <a href="#details" className="story-skip" data-shown={step > 0 && step < LAST}>
          Skip the tour
        </a>
      </div>
    </section>
  );
}
