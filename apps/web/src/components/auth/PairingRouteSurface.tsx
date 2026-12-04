import { Alert, AlertDescription } from "../ui/alert";
import { Link } from "@tanstack/react-router";
import type { AuthSessionState } from "@t3tools/contracts";
import { msg, T, useGT, useMessages } from "gt-react";
import React, { startTransition, useEffect, useEffectEvent, useRef, useState } from "react";

import {
  listHostedRelayPairingBindings,
  submitEnrolledHostedRelayPairing,
} from "../../connection/hostedRelayAdmission";
import { connectPairing } from "../../connection/onboarding";
import {
  peekPairingTokenFromUrl,
  stripPairingTokenFromUrl,
  submitServerAuthCredential,
} from "../../environments/primary";
import { DesktopPrimaryBackendRecovery } from "../settings/DesktopPrimaryBackendSettings";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { StandalonePage, StandalonePageHeader } from "../ui/standalone-page";
import { useAtomCommand } from "../../state/use-atom-command";
import { m, type MessageResolver } from "../../i18n/messages";

export function PairingPendingSurface() {
  const gt = useGT();
  return (
    <StandalonePage>
      <StandalonePageHeader
        title={gt("Pairing with this environment")}
        description={gt("Validating the pairing link and preparing your session.")}
      />
    </StandalonePage>
  );
}

export function PairingRouteSurface({
  auth,
  initialErrorMessage,
  onAuthenticated,
}: {
  auth: AuthSessionState["auth"];
  initialErrorMessage?: string;
  onAuthenticated: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [autoPairToken] = useState(peekPairingTokenFromUrl);
  const [credential, setCredential] = useState(autoPairToken ?? "");
  const [errorMessage, setErrorMessage] = useState(initialErrorMessage ?? "");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const autoSubmitAttemptedRef = useRef(false);

  const submitCredential = async (nextCredential: string) => {
    setIsSubmitting(true);
    setErrorMessage("");

    const submitError = await submitServerAuthCredential(nextCredential).then(
      () => null,
      (error) => errorMessageFromUnknown(error),
    );

    setIsSubmitting(false);

    if (submitError) {
      setErrorMessage(submitError);
      return;
    }

    startTransition(() => {
      onAuthenticated();
    });
  };

  const handleSubmit = async (event?: React.SubmitEvent<HTMLFormElement>) => {
    event?.preventDefault();
    await submitCredential(credential);
  };

  const autoSubmit = useEffectEvent((token: string) => {
    void submitCredential(token);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- strips the pairing token from the URL and submits it once when the route carries one
  useEffect(() => {
    if (!autoPairToken || autoSubmitAttemptedRef.current) {
      return;
    }

    autoSubmitAttemptedRef.current = true;
    stripPairingTokenFromUrl();
    autoSubmit(autoPairToken);
  }, [autoPairToken]);

  return (
    <StandalonePage>
      <StandalonePageHeader
        title={gt("Pair with this environment")}
        description={describeAuthGate(auth.bootstrapMethods, messages)}
      />

      <form className="mt-6 space-y-4" onSubmit={(event) => void handleSubmit(event)}>
        <div className="space-y-2">
          <label className="text-sm font-medium" htmlFor="pairing-token">
            <T>Pairing token</T>
          </label>
          <Input
            id="pairing-token"
            autoCapitalize="none"
            autoComplete="off"
            autoCorrect="off"
            disabled={isSubmitting}
            nativeInput
            onChange={(event) => setCredential(event.currentTarget.value)}
            placeholder={gt("Paste a one-time token or pairing secret")}
            spellCheck={false}
            value={credential}
          />
        </div>

        {errorMessage ? (
          <Alert variant="error">
            <AlertDescription>{errorMessage}</AlertDescription>
          </Alert>
        ) : null}

        <div className="flex flex-wrap gap-2">
          <Button disabled={isSubmitting} size="sm" type="submit">
            {isSubmitting ? gt("Pairing...") : gt("Continue")}
          </Button>
          <Button
            disabled={isSubmitting}
            onClick={() => window.location.reload()}
            size="sm"
            variant="outline"
          >
            <T>Reload app</T>
          </Button>
        </div>
      </form>

      <div className="mt-6 rounded-lg border border-border/70 bg-background/55 px-3 py-3 text-xs leading-relaxed text-muted-foreground">
        {describeSupportedMethods(auth.bootstrapMethods, messages)}
      </div>

      <DesktopPrimaryBackendRecovery />
    </StandalonePage>
  );
}

/** Relay-bound environments this tab may reach once their relay operator admits it. */
export function HostedRelayPairingRouteSurface() {
  return <HostedRelayPairingForm bindings={listHostedRelayPairingBindings()} />;
}

function HostedRelayPairingForm({
  bindings,
}: {
  bindings: ReturnType<typeof listHostedRelayPairingBindings>;
}) {
  const gt = useGT();
  const connect = useAtomCommand(connectPairing, { reportFailure: false, reportDefect: false });
  const onlyOrigin = bindings.length === 1 ? (bindings[0]?.httpsOrigin ?? null) : null;
  const [selectedOrigin, setSelectedOrigin] = useState(onlyOrigin);
  const [operatorTicket, setOperatorTicket] = useState("");
  const [pairingCode, setPairingCode] = useState("");
  const [status, setStatus] = useState<
    "ready" | "submitting" | "connected" | "admission-error" | "pairing-error"
  >("ready");
  const binding = bindings.find(({ httpsOrigin }) => httpsOrigin === selectedOrigin);
  const submitting = status === "submitting";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- strips destination credentials from the address bar
  useEffect(stripPairingTokenFromUrl, []);

  const submit = async (event: React.SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!binding || !operatorTicket.trim() || submitting || status === "connected") return;
    setStatus("submitting");
    setOperatorTicket("");
    try {
      const result = await submitEnrolledHostedRelayPairing(
        binding,
        operatorTicket.trim(),
        pairingCode.trim(),
        (input) => {
          setPairingCode("");
          return connect(input);
        },
      );
      setStatus(result?._tag === "Failure" ? "pairing-error" : "connected");
    } catch {
      setStatus("admission-error");
    }
  };

  return (
    <StandalonePage>
      <StandalonePageHeader
        title={gt("Connect through a relay")}
        description={gt(
          "Choose an enrolled environment and enter a one-time ticket from its relay operator.",
        )}
      />
      {status === "connected" ? (
        <div className="mt-6 space-y-4">
          <p role="status">{gt("Relay access is ready for this tab.")}</p>
          <Button size="sm" render={<Link to="/" replace />}>
            {gt("Open app")}
          </Button>
        </div>
      ) : (
        <form className="mt-6 space-y-4" onSubmit={(event) => void submit(event)}>
          <div className="space-y-2">
            <label className="text-sm font-medium" htmlFor="hosted-relay-environment">
              {gt("Enrolled environment")}
            </label>
            <Select
              disabled={submitting}
              value={selectedOrigin}
              onValueChange={(origin) => {
                setSelectedOrigin(origin);
                setOperatorTicket("");
                setPairingCode("");
              }}
            >
              <SelectTrigger id="hosted-relay-environment">
                <SelectValue placeholder={gt("Choose an environment")}>
                  {binding ? `${binding.environmentId} · ${binding.httpsOrigin}` : undefined}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {bindings.map(({ httpsOrigin, environmentId }) => (
                  <SelectItem key={httpsOrigin} value={httpsOrigin}>
                    {environmentId} · {httpsOrigin}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
          <div className="space-y-2">
            <label className="text-sm font-medium" htmlFor="hosted-relay-ticket">
              {gt("Operator relay ticket")}
            </label>
            <Input
              id="hosted-relay-ticket"
              nativeInput
              type="password"
              autoComplete="off"
              disabled={submitting || !binding}
              onChange={(event) => setOperatorTicket(event.currentTarget.value)}
              required
              value={operatorTicket}
            />
          </div>
          <div className="space-y-2">
            <label className="text-sm font-medium" htmlFor="hosted-destination-token">
              {gt("Destination pairing token")}
            </label>
            <Input
              id="hosted-destination-token"
              nativeInput
              type="password"
              autoComplete="off"
              disabled={submitting || !binding}
              onChange={(event) => setPairingCode(event.currentTarget.value)}
              value={pairingCode}
            />
            <p className="text-xs text-muted-foreground">
              {gt("Leave this blank if the environment is already paired.")}
            </p>
          </div>
          {status === "admission-error" || status === "pairing-error" ? (
            <Alert variant="error">
              <AlertDescription>
                {status === "admission-error"
                  ? gt("Relay access could not be confirmed. Request a fresh operator ticket.")
                  : gt(
                      "The environment could not be paired. Request a new pairing token and operator ticket before trying again.",
                    )}
              </AlertDescription>
            </Alert>
          ) : null}
          <Button
            disabled={submitting || !binding || !operatorTicket.trim()}
            size="sm"
            type="submit"
          >
            {submitting ? gt("Connecting…") : gt("Connect")}
          </Button>
        </form>
      )}
    </StandalonePage>
  );
}

function errorMessageFromUnknown(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }

  if (typeof error === "string" && error.trim().length > 0) {
    return error;
  }

  return m(msg("Authentication failed."));
}

function describeAuthGate(
  bootstrapMethods: ReadonlyArray<string>,
  resolve: MessageResolver,
): string {
  if (bootstrapMethods.includes("desktop-bootstrap")) {
    return resolve(
      msg("This environment expects a trusted pairing credential before the app can connect."),
    );
  }

  return resolve(msg("Enter a pairing token to start a session with this environment."));
}

function describeSupportedMethods(
  bootstrapMethods: ReadonlyArray<string>,
  resolve: MessageResolver,
): string {
  if (
    bootstrapMethods.includes("desktop-bootstrap") &&
    bootstrapMethods.includes("one-time-token")
  ) {
    return resolve(
      msg(
        "Desktop-managed pairing and one-time pairing tokens are both accepted for this environment.",
      ),
    );
  }

  if (bootstrapMethods.includes("desktop-bootstrap")) {
    return resolve(
      msg(
        "This environment is desktop-managed. Open it from the desktop app or paste a bootstrap credential if one was issued explicitly.",
      ),
    );
  }

  return resolve(
    msg(
      "This environment accepts one-time pairing tokens. Pairing links can open this page directly, or you can paste the token here.",
    ),
  );
}
