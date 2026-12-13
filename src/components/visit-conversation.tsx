"use client";

import { useEffect, useId, useRef, useState } from "react";
import { AllyMark } from "@/components/ally-mark";
import { api } from "@/lib/api";

const PROCESSING_STAGES = [
  "Reading this visit…",
  "Understanding your question…",
  "Looking at the documents…",
  "Checking the amounts…",
  "Writing a reply…",
] as const;

type ConversationSection = {
  id: string;
  title: string;
  body: string;
};

type ConversationTurn = {
  reply: string;
  sections?: ConversationSection[];
  understanding: string;
  evidence: Array<{
    documentId: string | null;
    filename: string;
    kind: string;
    detail: string;
    source: "document" | "user" | "finding";
  }>;
  assessment: {
    finding: string | null;
    matches: string[];
    conflicts: string[];
    unknowns: string[];
  };
  nextAction: { kind: string; label: string; href: string | null };
  visitFactsChanged: boolean;
};

type ConversationMessage = {
  id: string;
  role: string;
  content: string;
  turn: ConversationTurn | null;
  createdAt: string;
};

type ConversationPayload = {
  conversation: {
    id: string;
    understanding: string | null;
    scope: { label: string };
    opener: string;
    starters: string[];
    identity: string;
    messages: ConversationMessage[];
  };
};

export function VisitConversation({ visitId }: { visitId: string }) {
  const titleId = useId();
  const logRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const openRef = useRef(true);
  const [conversation, setConversation] = useState<ConversationPayload["conversation"] | null>(null);
  const [request, setRequest] = useState("");
  const [open, setOpen] = useState(true);
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState<string>(PROCESSING_STAGES[0]);
  const [unseenReply, setUnseenReply] = useState(false);
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState("");
  const [optimisticUser, setOptimisticUser] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const response = await api<ConversationPayload>(`/api/visits/${visitId}/conversation`);
      if (cancelled) return;
      if (!response.ok) {
        setMessage(response.data.error.message);
        setLoading(false);
        return;
      }
      setConversation(response.data.conversation);
      setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [visitId]);

  useEffect(() => {
    openRef.current = open;
    if (!open) return;
    setUnseenReply(false);
    const frame = window.requestAnimationFrame(() => inputRef.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, [open]);

  useEffect(() => {
    if (window.location.hash === "#visit-ask") setOpen(true);
  }, []);

  useEffect(() => {
    if (!pending) {
      setStatus(PROCESSING_STAGES[0]);
      return;
    }
    let index = 0;
    setStatus(PROCESSING_STAGES[0]);
    const timer = window.setInterval(() => {
      index = Math.min(index + 1, PROCESSING_STAGES.length - 1);
      setStatus(PROCESSING_STAGES[index]!);
    }, 2400);
    return () => window.clearInterval(timer);
  }, [pending]);

  useEffect(() => {
    const node = logRef.current;
    if (!node || !open) return;
    node.scrollTop = node.scrollHeight;
  }, [conversation?.messages, optimisticUser, pending, status, open]);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape" && open) setOpen(false);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  async function send(text: string) {
    const trimmed = text.trim();
    if (!trimmed || pending) return;
    setOpen(true);
    setPending(true);
    setMessage("");
    setOptimisticUser(trimmed);
    setRequest("");
    const response = await api<ConversationPayload>(`/api/visits/${visitId}/conversation`, {
      method: "POST",
      body: { request: trimmed },
    });
    setPending(false);
    setOptimisticUser(null);
    if (!response.ok) {
      setRequest(trimmed);
      setMessage(response.data.error.message);
      setOpen(true);
      return;
    }
    setConversation(response.data.conversation);
    if (!openRef.current) setUnseenReply(true);
  }

  const messages = conversation?.messages ?? [];

  return (
    <aside
      className={open ? "ally-dock ally-dock-open" : "ally-dock ally-dock-collapsed"}
      id="visit-ask"
      aria-labelledby={titleId}
    >
      {open ? (
        <div className="ally-chat">
          <header className="ally-chat-header">
            <span className="ally-mark-wrap ally-mark-wrap-sm">
              <AllyMark className="ally-mark" />
            </span>
            <div className="ally-intro">
              <h2 id={titleId}>Ally</h2>
              <p className="ally-role">Your CareUnfold AI assistant</p>
            </div>
            <button className="ghost ally-chat-close" type="button" onClick={() => setOpen(false)} aria-label="Minimize Ally">
              Minimize
            </button>
          </header>

          <div className="ally-chat-log" ref={logRef}>
            {loading ? <p className="muted">Opening this visit…</p> : null}
            {conversation && messages.length === 0 && !optimisticUser ? (
              <div className="conversation-bubble assistant">
                <span className="conversation-speaker">
                  <AllyMark className="ally-mark-inline" />
                  <span className="eyebrow">Ally</span>
                </span>
                <p>{conversation.opener}</p>
              </div>
            ) : null}
            {conversation && messages.length === 0 && !pending ? (
              <div className="suggestion-row">
                {conversation.starters.map((starter) => (
                  <button
                    className="secondary"
                    type="button"
                    key={starter}
                    disabled={pending}
                    onClick={() => void send(starter)}
                  >
                    {starter}
                  </button>
                ))}
              </div>
            ) : null}
            {messages.map((row, index) => (
              <ChatBubble
                key={row.id}
                row={row}
                turn={row.role === "assistant" ? row.turn : null}
                showReview={index === messages.length - 1 && row.role === "assistant" && !pending}
              />
            ))}
            {optimisticUser ? (
              <div className="conversation-bubble user">
                <span className="conversation-speaker">
                  <span className="eyebrow">You</span>
                </span>
                <p>{optimisticUser}</p>
              </div>
            ) : null}
            {pending ? (
              <div className="conversation-bubble assistant ally-processing" aria-live="polite">
                <span className="conversation-speaker">
                  <AllyMark className="ally-mark-inline" />
                  <span className="eyebrow">Ally</span>
                </span>
                <p>
                  <span className="ally-dots" aria-hidden="true">
                    <span />
                    <span />
                    <span />
                  </span>
                  {status}
                </p>
              </div>
            ) : null}
            {message ? <p className="form-error" role="alert">Error: {message}</p> : null}
          </div>

          <p className="ally-dock-identity">
            {conversation?.identity ?? "Ally reads the documents on this visit. It can be wrong."}
          </p>

          <form
            className="ally-composer"
            onSubmit={(event) => {
              event.preventDefault();
              void send(request);
            }}
          >
            <label className="visually-hidden" htmlFor="ally-chat-input">
              Message Ally about this visit
            </label>
            <textarea
              id="ally-chat-input"
              ref={inputRef}
              rows={2}
              value={request}
              placeholder="Ask about this visit"
              disabled={pending || loading}
              onChange={(event) => setRequest(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  void send(request);
                }
              }}
            />
            <button className="primary" type="submit" disabled={pending || loading || !request.trim()}>
              Send
            </button>
          </form>
        </div>
      ) : (
        <button className="ally-dock-toggle" type="button" onClick={() => setOpen(true)}>
          <span className="ally-mark-wrap ally-mark-wrap-sm">
            <AllyMark className="ally-mark" />
          </span>
          <span className="ally-intro">
            <span className="ally-dock-name" id={titleId}>Ally</span>
            <span className="ally-role">
              {pending ? status : unseenReply ? "Ally has a reply." : "Your CareUnfold AI assistant"}
            </span>
          </span>
        </button>
      )}
    </aside>
  );
}

function ChatBubble({
  row,
  turn,
  showReview = false,
}: {
  row: ConversationMessage;
  turn?: ConversationTurn | null;
  showReview?: boolean;
}) {
  const assistant = row.role === "assistant";
  const sections = turn?.sections?.length ? turn.sections : null;
  return (
    <div className={assistant ? "conversation-bubble assistant" : "conversation-bubble user"}>
      <span className="conversation-speaker">
        {assistant ? <AllyMark className="ally-mark-inline" /> : null}
        <span className="eyebrow">{assistant ? "Ally" : "You"}</span>
      </span>
      {sections ? <AllyReplySections sections={sections} nextAction={turn?.nextAction ?? null} /> : <p className="ally-reply-plain">{row.content}</p>}
      {showReview && turn ? <ConversationTurnView turn={turn} /> : null}
    </div>
  );
}

function AllyReplySections({
  sections,
  nextAction,
}: {
  sections: ConversationSection[];
  nextAction: ConversationTurn["nextAction"] | null;
}) {
  return (
    <div className="ally-reply-sections">
      {sections.map((section) => (
        <section key={section.id} className="ally-reply-section">
          <h3>{section.title}</h3>
          {section.body.split("\n").map((line, index) => (
            <p key={`${section.id}-${index}`}>{line}</p>
          ))}
          {section.id === "next" && nextAction?.href ? (
            <p>
              <a href={nextAction.href}>{nextAction.label}</a>
            </p>
          ) : null}
        </section>
      ))}
    </div>
  );
}

function ConversationTurnView({ turn }: { turn: ConversationTurn }) {
  return (
    <details className="conversation-review">
      <summary>What Ally checked</summary>
      <div className="stack">
        <section className="stack">
          <h3>Evidence</h3>
          {turn.evidence.length === 0 ? (
            <p className="muted">No documents are cited yet.</p>
          ) : (
            <ul className="list">
              {turn.evidence.map((item) => (
                <li key={`${item.filename}-${item.detail}`}>
                  {item.documentId ? <a href={`/api/documents/${item.documentId}`}>{item.filename}</a> : <span>{item.filename}</span>}
                  <div className="muted">{item.detail} · {item.source === "document" ? "Document fact" : item.source === "user" ? "Your statement" : "Assistant finding"}</div>
                </li>
              ))}
            </ul>
          )}
        </section>
        <section className="stack">
          <h3>Assessment</h3>
          {turn.assessment.finding ? <p><strong>{turn.assessment.finding}</strong></p> : null}
          {turn.assessment.matches.map((item) => (
            <p key={item}>Matches: {item}</p>
          ))}
          {turn.assessment.conflicts.map((item) => (
            <p key={item}>Conflicts: {item}</p>
          ))}
          {turn.assessment.unknowns.map((item) => (
            <p key={item}>Still unknown: {item}</p>
          ))}
          {turn.assessment.matches.length === 0 && turn.assessment.conflicts.length === 0 && turn.assessment.unknowns.length === 0 ? (
            <p className="muted">No assessment yet.</p>
          ) : null}
        </section>
        <section className="stack">
          <h3>Next action</h3>
          {turn.nextAction.href ? (
            <p><a href={turn.nextAction.href}>{turn.nextAction.label}</a></p>
          ) : (
            <p className="muted">{turn.nextAction.label}</p>
          )}
          <p className="muted">This conversation does not change the visit record.</p>
        </section>
      </div>
    </details>
  );
}
