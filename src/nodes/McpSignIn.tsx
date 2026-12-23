/**
 * Sign-in settings for an MCP server: the user's own OAuth client, and signing
 * in and out. Always reachable, unlike the Authorize button, which only shows
 * after a 401 while listing tools. Google lists tools without a login and only
 * refuses the call itself.
 *
 * Everything is stored by the plugin's main-process part in ~/.voiden, never in
 * the .void file. The client secret is sent there but never read back.
 */

import React from "react";

export interface OwnClientStatus {
  clientId: string;
  hasSecret: boolean;
  scopes: string;
  redirectPort?: number;
  signedIn: boolean;
}

const invoke = (channel: string, args: any): Promise<OwnClientStatus> =>
  (window as any).electron.ipc.invoke(`ext:voiden-mcp-client:${channel}`, args);

/** The saved settings for `serverUrl`; null while there is no URL, or no
 *  main-process part to ask (it loads at app start). */
export function useSignInStatus(serverUrl: string) {
  const [status, setStatus] = React.useState<OwnClientStatus | null>(null);
  const refresh = React.useCallback(async () => {
    try {
      setStatus(serverUrl ? await invoke("get-own-client", { serverUrl }) : null);
    } catch {
      setStatus(null);
    }
  }, [serverUrl]);
  React.useEffect(() => { void refresh(); }, [refresh]);
  return { status, setStatus, refresh };
}

const GOOGLE_SETUP_URL = "https://developers.google.com/workspace/guides/configure-mcp-servers";

function isGoogle(serverUrl: string): boolean {
  try {
    return new URL(serverUrl).hostname.endsWith(".googleapis.com");
  } catch {
    return false;
  }
}

interface Props {
  serverUrl: string;
  status: OwnClientStatus;
  onStatus: (status: OwnClientStatus) => void;
  /** Runs the browser sign-in. Resolves when it is over. */
  onSignIn: () => Promise<void>;
  signingIn: boolean;
  /** Stops waiting for the browser. */
  onCancel: () => void;
  error: string | null;
  disabled: boolean;
}

/** Stops the sign-in waiting on the browser for `serverUrl`. */
export async function cancelSignIn(serverUrl: string): Promise<void> {
  try {
    await (window as any).electron.ipc.invoke("ext:voiden-mcp-client:cancel-sign-in", { serverUrl });
  } catch {
    // An older main-process part has no cancel; the sign-in then times out.
  }
}

export function McpSignIn({ serverUrl, status, onStatus, onSignIn, signingIn, onCancel, error, disabled }: Props) {
  const [clientId, setClientId] = React.useState(status.clientId);
  // undefined: not touched, so the saved secret is kept.
  const [secret, setSecret] = React.useState<string | undefined>(undefined);
  const [scopes, setScopes] = React.useState(status.scopes);
  const [port, setPort] = React.useState(status.redirectPort ? String(status.redirectPort) : "");
  const [saveError, setSaveError] = React.useState<string | null>(null);
  const [copied, setCopied] = React.useState<"yes" | "no" | null>(null);

  const copyLink = async () => {
    let ok = false;
    try {
      ok = await (window as any).electron.ipc.invoke("ext:voiden-mcp-client:copy-sign-in-link", { serverUrl });
    } catch {
      ok = false;
    }
    setCopied(ok ? "yes" : "no");
    setTimeout(() => setCopied(null), 2000);
  };

  const run = async (action: () => Promise<OwnClientStatus>): Promise<boolean> => {
    setSaveError(null);
    try {
      onStatus(await action());
      return true;
    } catch (err: any) {
      // Electron prefixes errors that cross IPC.
      setSaveError(String(err?.message ?? err).replace(/^Error invoking remote method '[^']*': (Error: )?/, ""));
      return false;
    }
  };

  const save = async () => {
    const saved = await run(() => invoke("save-own-client", {
      serverUrl, clientId, clientSecret: secret, scopes, redirectPort: port.trim() ? Number(port) : undefined,
    }));
    if (saved) setSecret(undefined);
    return saved;
  };

  // Wraps under its label when the editor is narrow, instead of shrinking away.
  const inputStyle: React.CSSProperties = { flex: "1 1 160px", minWidth: 0 };
  const inputClass =
    "px-2 py-1 bg-editor border border-border rounded text-sm text-text font-mono focus:outline-none focus:border-accent disabled:opacity-50";
  const buttonClass =
    "shrink-0 px-2 py-0.5 text-xs font-mono border border-border rounded text-text hover:border-accent disabled:opacity-40";
  const field = (label: string, input: React.ReactNode) => (
    <label className="flex items-center gap-2 flex-wrap">
      <span className="text-xs text-comment w-24 shrink-0">{label}</span>
      {input}
    </label>
  );
  const shownError = saveError || error;

  return (
    <div className="bg-panel border-b border-border px-3 py-2 space-y-2" data-testid="mcp-sign-in">
      <p className="text-xs text-comment">
        {isGoogle(serverUrl) ? (
          <>
            Google needs an OAuth client you create. In Google Cloud, create one of type Desktop app with
            {" "}&quot;Use this client for an AI-powered agent&quot; ticked, then enter it here.{" "}
            <a href={GOOGLE_SETUP_URL} target="_blank" rel="noreferrer" className="underline">Setup guide</a>
          </>
        ) : (
          "Leave the client ID empty unless the server asks for your own OAuth client."
        )}
        {" "}These settings stay on this computer, not in the file.
      </p>
      {field("Client ID", (
        <input type="text" value={clientId} onChange={(e) => setClientId(e.target.value)} disabled={disabled} className={inputClass} style={inputStyle} />
      ))}
      {field("Client secret", (
        <input
          type="password"
          value={secret ?? ""}
          onChange={(e) => setSecret(e.target.value)}
          disabled={disabled}
          placeholder={status.hasSecret ? "Saved. Type to replace it" : ""}
          className={inputClass} style={inputStyle}
        />
      ))}
      {field("Scopes", (
        <input
          type="text"
          value={scopes}
          onChange={(e) => setScopes(e.target.value)}
          disabled={disabled}
          placeholder="All the server offers"
          className={inputClass} style={inputStyle}
        />
      ))}
      {field("Redirect port", (
        <input type="text" inputMode="numeric" value={port} onChange={(e) => setPort(e.target.value)} disabled={disabled} placeholder="Any free port" className={inputClass} style={inputStyle} />
      ))}
      {port.trim() && (
        <p className="text-xs text-comment">
          Add this redirect URI to your OAuth client: <span className="font-mono text-text">http://127.0.0.1:{port.trim()}/callback</span>
        </p>
      )}
      {shownError && <p className="text-xs text-status-error">{shownError}</p>}
      {signingIn && (
        <p className="text-xs text-comment">
          Finish signing in in your browser. Opened the wrong browser? Copy the sign-in link and open it in the right one.
        </p>
      )}
      <div className="flex items-center gap-2 flex-wrap">
        <button className={buttonClass} disabled={disabled || signingIn} onClick={async () => { if (await save()) await onSignIn(); }}>
          {signingIn ? "Waiting for browser…" : "Save and sign in"}
        </button>
        {signingIn ? (
          <>
            <button className={buttonClass} onClick={() => void copyLink()}>
              {copied === "yes" ? "Copied" : copied === "no" ? "No link yet" : "Copy sign-in link"}
            </button>
            <button className={buttonClass} onClick={onCancel}>Cancel</button>
          </>
        ) : (
          <button className={buttonClass} disabled={disabled} onClick={() => void save()}>Save</button>
        )}
        {status.signedIn && (
          <button className={buttonClass} disabled={disabled || signingIn} onClick={() => void run(() => invoke("sign-out", { serverUrl }))}>
            Sign out
          </button>
        )}
        <span className="text-xs text-comment ml-auto">{status.signedIn ? "Signed in" : "Not signed in"}</span>
      </div>
    </div>
  );
}
