import { useAtomValue } from "@effect/atom-react";
import {
  AVAILABLE_CONNECTION_STATE,
  presentConnectionState,
} from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/AppText";
import { environmentCatalog } from "../../connection/catalog";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { RequestActionButton } from "../threads/RequestActionButton";
import { normalizePairingCode, thisPhoneLabel, thisPhonePairingProof } from "./ownerPhonePairing";

const CODE_LENGTH = 16;

const MESSAGES = {
  "no-code": "No code is waiting. Show one on your Mac first.",
  "wrong-code": "That code didn't match. Check it, or show a new one on your Mac.",
  "save-failed": "Your Mac couldn't save it. Try again.",
} as const;

/**
 * Over T3 Connect, owner actions need this phone added on the host once: Settings ›
 * Connections › Your phones › Show code, typed here. Only a proof bound to this
 * phone's key leaves the phone.
 */
export function AddThisPhone({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const claim = useAtomCommand(serverEnvironment.claimOwnerPhone, {
    label: "add this phone",
    reportFailure: false,
    reportDefect: false,
  });
  const [code, setCode] = useState("");
  const [state, setState] = useState<"idle" | "sending" | "added">("idle");
  const [message, setMessage] = useState<string | null>(null);
  const inFlight = useRef(false);
  const [label, setLabel] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void thisPhoneLabel().then(
      (value) => live && setLabel(value),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, []);
  const managedByMac =
    useAtomValue(serverEnvironment.configValueAtom(environmentId))?.environment.capabilities
      .ownerPhoneSync === true;
  const ready = normalizePairingCode(code).length === CODE_LENGTH;
  // The Mac accepts the code only over the encrypted connection.
  const connection = useAtomValue(environmentCatalog.stateAtom(environmentId));
  const encrypted =
    presentConnectionState(
      Option.getOrElse(AsyncResult.value(connection), () => AVAILABLE_CONNECTION_STATE),
    ).encryption === "end-to-end";

  const submit = async () => {
    if (inFlight.current || !ready) return;
    inFlight.current = true;
    setState("sending");
    setMessage(null);
    try {
      const proof = await thisPhonePairingProof(code);
      const result = await claim({ environmentId, input: { proof } });
      if (result._tag === "Success" && result.value.result === "trusted") {
        setState("added");
        setCode("");
        return;
      }
      setState("idle");
      setMessage(
        result._tag === "Success"
          ? MESSAGES[result.value.result as keyof typeof MESSAGES]
          : "Couldn't reach your Mac. If Settings › Connections › Your phones lists this phone, it's added.",
      );
    } catch {
      setState("idle");
      setMessage("This phone's key couldn't be read. Try again.");
    } finally {
      inFlight.current = false;
    }
  };

  if (state === "added") {
    return (
      <Text className="text-sm text-foreground-muted">Added. Reconnecting with full access…</Text>
    );
  }

  if (managedByMac) {
    return (
      <Text className="text-sm leading-5 text-foreground-muted">
        This computer gets your phone from your Mac. Add this phone there, and it has full access
        here too.
      </Text>
    );
  }

  if (!encrypted) {
    return (
      <Text className="text-sm leading-5 text-foreground-muted">
        This phone can be added only over an encrypted connection. If Settings › Connections shows
        this computer as not encrypted, turn encryption back on there.
      </Text>
    );
  }

  return (
    <View className="gap-2">
      <Text className="text-sm leading-5 text-foreground-muted">
        Add this phone once: on your Mac open Settings › Connections › Your phones, click Show code,
        and type it here. Then it approves keys and runs owner actions from anywhere.
        {label ? ` The Mac will list it as ${label}.` : ""}
      </Text>
      <TextInput
        accessibilityLabel="Code from your Mac"
        placeholder="XXXX-XXXX-XXXX-XXXX"
        value={code}
        onChangeText={setCode}
        editable={state !== "sending"}
        autoCorrect={false}
        autoCapitalize="characters"
        autoComplete="off"
        textContentType="oneTimeCode"
        spellCheck={false}
        returnKeyType="done"
        submitBehavior="blurAndSubmit"
        onSubmitEditing={() => void submit()}
      />
      {message ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {message}
        </Text>
      ) : null}
      <RequestActionButton
        label={state === "sending" ? "Adding…" : "Add this phone"}
        disabled={state === "sending" || !ready}
        onPress={() => void submit()}
      />
    </View>
  );
}
