import type { createOutput } from "@clifn/core";

import {
  listRegisteredMachines, registerMachine,
  type MachineInUse, type MachineRegistrationInput, type RegisteredMachine,
} from "../remote/machines.js";

export type MachineCommand = { action: "list" } | ({ action: "register" } & MachineRegistrationInput);

export interface MachineCommandContext {
  stateDir: string;
  isInUse: MachineInUse;
  output: Pick<ReturnType<typeof createOutput>, "mode" | "info" | "success" | "table" | "json">;
}

function machineSummary({ name, provider, sshHost, signIn, maxLifeMs }: RegisteredMachine) {
  return { name, provider, sshHost, signIn, maxLifeMs };
}

/** CLI callers handle argument parsing and render errors through the existing output service. */
export async function runMachineCommand(command: MachineCommand, context: MachineCommandContext): Promise<number> {
  const { stateDir, isInUse, output } = context;
  if (command.action === "list") {
    const machines = (await listRegisteredMachines(stateDir)).map(machineSummary);
    if (output.mode === "json") output.json({ ok: true, machines });
    else if (machines.length === 0) output.info("No machines registered.");
    else output.table({ columns: ["name", "provider", "sshHost", "signIn", "maxLifeMs"], rows: machines });
    return 0;
  }
  const machine = machineSummary(await registerMachine({ ...command, stateDir, isInUse }));
  if (output.mode === "json") output.json({ ok: true, machine });
  else output.success(`Registered ${machine.name} (${machine.sshHost}, sign-in ${machine.signIn}, ${machine.maxLifeMs} ms).`);
  return 0;
}
