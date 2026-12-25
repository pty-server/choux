<script lang="ts">
  import SvelteDiff from "@humanspeak/svelte-diff";
  import Highlight from "svelte-highlight";
  import bash from "svelte-highlight/languages/bash";
  import javascript from "svelte-highlight/languages/javascript";
  import perl from "svelte-highlight/languages/perl";
  import php from "svelte-highlight/languages/php";
  import python from "svelte-highlight/languages/python";
  import ruby from "svelte-highlight/languages/ruby";
  import sql from "svelte-highlight/languages/sql";
  import "svelte-highlight/styles/github-dark.css";
  import { commandSegments, type CommandLanguage } from "./heredoc";
  import { createQuestionGestureGuard, wrapIndex } from "./questionGesture";
  import type { PendingQuestion, QuestionResponseResult } from "../../registry/types";

  interface Props {
    question: PendingQuestion | undefined;
    queued?: number;
    onRespond: (id: string, response: { answer: string; note?: string } | { cancelled: true; note?: string }) => QuestionResponseResult;
  }

  const GRAMMARS: Partial<Record<CommandLanguage, typeof bash>> = { bash, python, javascript, ruby, perl, php, sql };

  let { question, queued = 0, onRespond }: Props = $props();
  let note = $state("");
  let error = $state("");
  let overlay = $state<HTMLDivElement>();
  let now = $state(Date.now());
  let displacedFocus: HTMLElement | undefined;
  const guard = createQuestionGestureGuard(() => performance.now());

  const showsDiff = $derived(question?.blocks.some((block) => block.kind === "diff") === true);
  const questionId = $derived(question?.id);
  const deadline = $derived(question?.expiresAt);
  const remainingMs = $derived(deadline === undefined ? undefined : Math.max(0, deadline - now));
  const remainingFraction = $derived(
    remainingMs === undefined || !question?.ttlMs ? 0 : remainingMs / question.ttlMs,
  );

  $effect(() => {
    if (deadline === undefined) return;
    now = Date.now();
    const timer = setInterval(() => (now = Date.now()), 250);
    return () => clearInterval(timer);
  });

  $effect(() => {
    const shownId = questionId;
    guard.show(shownId);
    note = "";
    error = "";
    if (shownId === undefined) {
      returnDisplacedFocus();
      return;
    }
    return afterNextPaint(() => guard.painted(shownId));
  });

  function afterNextPaint(callback: () => void): () => void {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const frame = requestAnimationFrame(() => (timer = setTimeout(callback, 0)));
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }

  function focusWithoutScrolling(element: HTMLElement): void {
    element.focus({ preventScroll: true });
  }

  function controlUnder(event: Event): string | undefined {
    if (!(event.target instanceof Element)) return undefined;
    return event.target.closest<HTMLElement>("[data-question-control]")?.dataset.questionControl;
  }

  function trackPointerDown(event: PointerEvent): void {
    guard.pointerDown({ button: event.button, isPrimary: event.isPrimary, control: controlUnder(event) });
  }

  function trackKeyDown(event: KeyboardEvent): void {
    guard.keyDown({
      key: event.key,
      code: event.code,
      repeat: event.repeat,
      isComposing: event.isComposing,
      control: controlUnder(event),
    });
  }

  function keepFocusInDialog(event: FocusEvent): void {
    if (!overlay || !(event.target instanceof Node) || overlay.contains(event.target)) return;
    if (event.target instanceof HTMLElement) displacedFocus = event.target;
    const dialog = overlay.querySelector<HTMLElement>(".dialog");
    if (dialog) focusWithoutScrolling(dialog);
  }

  function returnDisplacedFocus(): void {
    if (questionId !== undefined || displacedFocus === undefined || guard.holdsActivationKey()) return;
    if (displacedFocus.isConnected && document.activeElement === document.body) focusWithoutScrolling(displacedFocus);
    displacedFocus = undefined;
  }

  function trackKeyUp(event: KeyboardEvent): void {
    guard.keyUp(event);
    returnDisplacedFocus();
  }

  function keepFocusOnBackdropPress(event: MouseEvent): void {
    if (event.target === event.currentTarget) event.preventDefault();
  }

  function normalizedNote(): string | undefined {
    const value = note.trim();
    return value || undefined;
  }

  function respond(event: MouseEvent, control: string, response: { answer: string } | { cancelled: true }): void {
    const answeredId = guard.activate({ control, clickCount: event.detail });
    if (answeredId === undefined || answeredId !== questionId) return;
    const result = onRespond(answeredId, { ...response, ...(normalizedNote() === undefined ? {} : { note: normalizedNote() }) });
    error = result.ok ? "" : result.error;
  }

  function tabStops(container: HTMLElement): HTMLElement[] {
    const candidates = Array.from(container.querySelectorAll<HTMLElement>("button:enabled, textarea:enabled, .scrollable"));
    return candidates.filter((element) => !element.matches(".scrollable") || element.scrollHeight > element.clientHeight);
  }

  function moveFocus(elements: HTMLElement[], step: 1 | -1): void {
    const current = elements.findIndex((element) => element === document.activeElement);
    elements[wrapIndex(current, step, elements.length)]?.focus();
  }

  function navigateByKey(event: KeyboardEvent & { currentTarget: HTMLElement }): void {
    event.stopPropagation();
    if (event.key === "Escape") event.preventDefault();
    if (event.isComposing || event.ctrlKey || event.altKey || event.metaKey) return;
    if (event.key === "Tab") {
      event.preventDefault();
      moveFocus(tabStops(event.currentTarget), event.shiftKey ? -1 : 1);
      return;
    }
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : undefined;
    if (step === undefined || !document.activeElement?.matches(".option")) return;
    event.preventDefault();
    moveFocus(Array.from(event.currentTarget.querySelectorAll<HTMLElement>(".option")), step);
  }
</script>

<svelte:window
  onpointerdowncapture={trackPointerDown}
  onpointerupcapture={(event) => guard.pointerUp(event)}
  onpointercancelcapture={(event) => guard.pointerCancel(event)}
  onkeydowncapture={trackKeyDown}
  onkeyupcapture={trackKeyUp}
  onfocus={() => guard.windowFocused()}
  onblur={() => guard.windowBlurred()}
  onfocusin={keepFocusInDialog}
/>

{#if question}
  <div class="overlay" role="presentation" bind:this={overlay} onmousedown={keepFocusOnBackdropPress}>
    {#key question.id}
      <div
        class="dialog"
        class:wide={showsDiff}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="question-title"
        aria-describedby="question-message"
        tabindex="-1"
        {@attach focusWithoutScrolling}
        onkeydown={navigateByKey}
      >
        {#if remainingMs !== undefined}
          <div class="countdown" role="timer" aria-label="Time left to answer">
            <div class="bar" style:width="{remainingFraction * 100}%"></div>
          </div>
        {/if}
        <div class="source">
          <span>{question.serverLabel} · {question.sessionLabel}</span>
          {#if queued > 0}<span class="queued">{queued} more waiting</span>{/if}
        </div>
        <h2 id="question-title">{question.title || "Question"}</h2>
        <p id="question-message" class="message scrollable" tabindex="-1">{question.message}</p>
        {#if question.blocks.length > 0}
          <div class="blocks scrollable" tabindex="-1">
            {#each question.blocks as block, index (index)}
              <section class="block">
                {#if block.kind === "command"}
                  <header>
                    <span class="kind">Command</span>
                    {#if block.cwd}<span class="cwd">{block.cwd}</span>{/if}
                    {#each block.badges ?? [] as badge (badge)}<span class="badge">{badge}</span>{/each}
                  </header>
                  <div class="code">
                    {#each commandSegments(block.command) as segment, position (position)}
                      {@const grammar = GRAMMARS[segment.language]}
                      {#if grammar}<Highlight language={grammar} code={segment.code} />{:else}<pre>{segment.code}</pre>{/if}
                    {/each}
                  </div>
                {:else if block.kind === "diff"}
                  <header>
                    <span class="kind">{block.before.length === 0 ? "New content" : "Change"}</span>
                    {#if block.path}<span class="cwd">{block.path}</span>{/if}
                    {#each block.badges ?? [] as badge (badge)}<span class="badge">{badge}</span>{/each}
                  </header>
                  <div class="diff">
                    <SvelteDiff originalText={block.before} modifiedText={block.after} cleanupSemantic>
                      {#snippet remove(text: string)}<del>{text}</del>{/snippet}
                      {#snippet insert(text: string)}<ins>{text}</ins>{/snippet}
                      {#snippet lineBreak()}<br />{/snippet}
                    </SvelteDiff>
                  </div>
                {:else}
                  <header><span class="kind">{block.title || "Details"}</span></header>
                  <dl>
                    {#each block.fields as field (field.label)}
                      <dt>{field.label}</dt>
                      <dd>{field.value}</dd>
                    {/each}
                  </dl>
                {/if}
              </section>
            {/each}
          </div>
        {/if}
        <div class="options" aria-label="Answer options">
          {#each question.options as option (option.id)}
            <button type="button" class="option" data-question-control="option:{option.id}" onclick={(event) => respond(event, `option:${option.id}`, { answer: option.id })}>
              <span>{option.label}</span>
              {#if option.description}<small>{option.description}</small>{/if}
              {#if option.preview}<pre class="preview">{option.preview}</pre>{/if}
            </button>
          {/each}
        </div>
        {#if question.notes}
          <label>
            Add a note <span>(optional)</span>
            <textarea bind:value={note} rows="3" placeholder="Add context for the requester"></textarea>
          </label>
        {/if}
        {#if error}<p class="error" role="alert">{error}</p>{/if}
        <div class="actions">
          {#if remainingMs !== undefined}
            <span class="remaining">{Math.ceil(remainingMs / 1000)}s left</span>
          {/if}
          <button type="button" class="cancel" data-question-control="cancel" onclick={(event) => respond(event, "cancel", { cancelled: true })}>Cancel request</button>
        </div>
      </div>
    {/key}
  </div>
{/if}

<style>
  .overlay { position: fixed; inset: 0; z-index: 200; display: grid; place-items: center; padding: var(--sp-4); background: rgba(0, 0, 0, 0.6); }
  .dialog { box-sizing: border-box; width: min(600px, 100%); max-height: calc(100dvh - 2rem); display: flex; flex-direction: column; gap: var(--sp-3); padding: var(--sp-4); color: var(--fg); background: var(--bg-elevated); border: 1px solid var(--border); border-radius: 6px; box-shadow: 0 18px 50px rgba(0, 0, 0, 0.35); overflow: hidden auto; scroll-padding-bottom: 4rem; }
  .dialog:focus { outline: none; }
  .dialog.wide { width: min(960px, 100%); }
  .source { display: flex; align-items: center; justify-content: space-between; gap: var(--sp-2); color: var(--fg-dim); font-size: 0.75rem; overflow-wrap: anywhere; }
  .queued { flex: 0 0 auto; padding: 1px var(--sp-2); border: 1px solid var(--border); border-radius: 999px; }
  h2, p { margin: 0; }
  h2 { font-size: 1rem; }
  .message { flex: 0 0 auto; max-height: 30dvh; padding-right: var(--sp-1); white-space: pre-wrap; overflow-wrap: anywhere; overflow-y: auto; line-height: 1.45; }
  .blocks { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; gap: var(--sp-2); overflow-y: auto; }
  .block { flex: 0 0 auto; display: flex; flex-direction: column; background: var(--bg); border: 1px solid var(--border); border-radius: 4px; overflow: hidden; }
  .block header { display: flex; align-items: center; gap: var(--sp-2); padding: var(--sp-1) var(--sp-2); background: var(--bg-elevated); border-bottom: 1px solid var(--border); font-size: 0.7rem; }
  .kind { color: var(--fg-dim); text-transform: uppercase; letter-spacing: 0.06em; }
  .cwd { flex: 1 1 auto; min-width: 0; color: var(--fg-dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .badge { flex: 0 0 auto; padding: 1px var(--sp-1); color: var(--status-offline); border: 1px solid currentColor; border-radius: 999px; }
  .code { padding: var(--sp-2); }
  .block :global(pre) { margin: 0; padding: 0; font: inherit; font-size: 0.85rem; line-height: 1.4; white-space: pre-wrap; overflow-wrap: anywhere; }
  .block :global(pre code.hljs) { padding: 0; background: transparent; }
  .diff { padding: var(--sp-2); font-size: 0.85rem; line-height: 1.4; white-space: pre-wrap; overflow-wrap: anywhere; }
  del, ins { text-decoration: none; border-radius: 2px; }
  del { color: var(--status-offline); background: color-mix(in srgb, var(--status-offline) 18%, transparent); }
  ins { color: var(--status-online); background: color-mix(in srgb, var(--status-online) 18%, transparent); }
  dl { display: grid; grid-template-columns: minmax(0, auto) minmax(0, 1fr); gap: var(--sp-1) var(--sp-3); margin: 0; padding: var(--sp-2); font-size: 0.85rem; }
  dt { color: var(--fg-dim); }
  dd { margin: 0; line-height: 1.4; white-space: pre-wrap; overflow-wrap: anywhere; }
  .options { flex: 0 0 auto; max-height: 40dvh; display: grid; align-content: start; gap: var(--sp-2); padding-right: var(--sp-1); overflow-y: auto; }
  .option { display: flex; flex-direction: column; align-items: stretch; gap: 2px; padding: var(--sp-2) var(--sp-3); color: var(--fg); text-align: left; background: var(--bg); border: 1px solid var(--border); border-radius: 4px; cursor: pointer; }
  .option:hover, .option:focus-visible { border-color: var(--accent); }
  .option:focus-visible, .cancel:focus-visible, .scrollable:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
  .preview { margin: var(--sp-1) 0 0; padding: var(--sp-2); color: var(--fg-dim); font: inherit; font-size: 0.8rem; line-height: 1.4; white-space: pre-wrap; overflow-wrap: anywhere; background: var(--bg-elevated); border: 1px solid var(--border); border-radius: 3px; }
  small, label span { color: var(--fg-dim); }
  label { display: flex; flex-direction: column; gap: var(--sp-1); color: var(--fg); font-size: 0.85rem; }
  textarea { resize: vertical; padding: var(--sp-2); color: var(--fg); font: inherit; background: var(--bg); border: 1px solid var(--border); border-radius: 4px; }
  textarea:focus { outline: none; border-color: var(--accent); }
  .countdown { height: 3px; margin: calc(var(--sp-4) * -1) calc(var(--sp-4) * -1) 0; background: var(--border); border-radius: 3px 3px 0 0; overflow: hidden; }
  .bar { height: 100%; background: var(--accent); transition: width 250ms linear; }
  .actions { position: sticky; bottom: calc(var(--sp-4) * -1); flex: 0 0 auto; margin: 0 calc(var(--sp-4) * -1) calc(var(--sp-4) * -1); padding: var(--sp-2) var(--sp-4) var(--sp-4); background: var(--bg-elevated); display: flex; align-items: center; justify-content: flex-end; gap: var(--sp-3); }
  .remaining { color: var(--fg-dim); font-size: 0.75rem; font-variant-numeric: tabular-nums; }
  .cancel { padding: var(--sp-1) var(--sp-3); color: var(--fg); background: var(--bg); border: 1px solid var(--border); border-radius: 3px; cursor: pointer; }
  .error { color: var(--status-offline); font-size: 0.85rem; }
</style>
