/**
 * Pi Roam's server half: whether the person who downloads a chat may read what
 * its messages mention. What nothing here knows is answered no.
 */
import {
  allow,
  type Context,
  callerKeyOf,
  checkValue,
  constant,
  defineFacet,
  deny,
  obj,
  type PersonId,
  type PiRoamPrincipal,
  type Reference,
  type SessionId,
  type Static,
  str,
} from "@earendil-works/pi-roam/v1";
import {
  Machine,
  type MachineId,
} from "@earendil-works/pi-roam/v1/environments";
import { ThingSubject } from "@earendil-works/pi-roam/v1/mentions";
import { givesTo, Things } from "@earendil-works/pi-roam/v1/server";
import {
  MachineConnections,
  type MachineKeep,
  reachMachine,
} from "@earendil-works/pi-roam/v1/server/environments";
import {
  placeReachNow,
  reachablePath,
} from "@earendil-works/pi-roam/v1/server/files";
import { ReadersRights } from "./rights.ts";

/** Pi Roam's mention types that name no thing; their plugins export no names. */
const FILE = "pi.files.file";
const SKILL = "pi.prompt.skill";
/** Pi Roam gives its HTML to agents only; people see it drawn. */
const WIDGET = "pi.html-widgets.widget";

const FileSubject = obj({
  machine: str<MachineId>({ min: 1, max: 200 }),
  path: str({ min: 1, max: 4_096 }),
});

type ThingsNow = Reference<typeof Things>;

/** Who asks, and where the message with the mention is. */
interface Reader {
  readonly caller: { readonly kind: "person"; readonly person: PersonId };
  readonly session: SessionId;
}

/** A thing: opening the chip needs Read on it, so this does too. */
async function mayReadThing(
  things: ThingsNow,
  { caller }: Reader,
  type: string,
  { workspace, thing }: Static<typeof ThingSubject>,
  ctx: Context,
): Promise<boolean> {
  const callerKey = callerKeyOf(caller);
  const answer = await things.answerOf({ workspace, thing, callerKey }, ctx);
  return answer?.kind === type && answer.ticks.includes("read");
}

/** A file: as in the Files pane, all of a machine with Use, else only the session's folders, links resolved. */
async function mayReadFile(
  things: ThingsNow,
  keep: MachineKeep,
  { caller, session }: Reader,
  { machine, path }: Static<typeof FileSubject>,
  ctx: Parameters<typeof placeReachNow>[3],
): Promise<boolean> {
  const at = { workspace: session, machine };
  const reach = await placeReachNow(things, at, caller, ctx);
  if (reach.kind !== "read") return reach.kind === "use";
  const on = await reachMachine(things, keep, session, machine, ctx);
  if (on === undefined) return false;
  await reachablePath(on, reach, session, path, ctx);
  return true;
}

/** The machines `caller` gets in `session`, with whether they may use each. */
async function machinesOf(
  self: Parameters<typeof givesTo>[0],
  session: SessionId,
  caller: Parameters<typeof givesTo>[2],
  ctx: Context,
): Promise<Map<string, boolean>> {
  const given = await givesTo(self, session, caller).watch(ctx);
  try {
    return new Map(
      Object.entries(given.value)
        .filter(([, answer]) => answer.implements === Machine.name)
        .map(([id, answer]) => [id, answer.ticks.includes("use")]),
    );
  } finally {
    await given.stop();
  }
}

export default defineFacet((host) => {
  host.serve(
    ReadersRights,
    (_params, _principal, { session }, self) => {
      const things = self.get(Things, {});
      const keep = self.registry(MachineConnections);
      return {
        mayRead: async ({ person, mentions }, ctx) => {
          const caller = { kind: "person", person } as const;
          const reader = { caller, session };
          const present = await things.answerOf(
            {
              workspace: session,
              thing: session,
              callerKey: callerKeyOf(caller),
            },
            ctx,
          );
          if (present === null) return mentions.map(() => false);
          /**
           * A skill's mention doesn't say which machine its file was on, so it
           * takes Use on every machine the session has.
           */
          const everyMachine = async (): Promise<boolean> => {
            const server = { kind: "server" } as const;
            const all = await machinesOf(self, session, server, ctx);
            const own = await machinesOf(self, session, caller, ctx);
            return all.size > 0 && [...all.keys()].every((id) => own.get(id));
          };
          return Promise.all(
            mentions.map(async ({ type, subject }) => {
              try {
                if (type === WIDGET) return false;
                if (type === SKILL) return await everyMachine();
                if (type === FILE) {
                  return (
                    checkValue(FileSubject, subject) === undefined &&
                    (await mayReadFile(
                      things,
                      keep.value,
                      reader,
                      subject as Static<typeof FileSubject>,
                      ctx,
                    ))
                  );
                }
                return (
                  checkValue(ThingSubject, subject) === undefined &&
                  (await mayReadThing(
                    things,
                    reader,
                    type,
                    subject as Static<typeof ThingSubject>,
                    ctx,
                  ))
                );
              } catch {
                // Refused, gone, or a machine out of reach.
                ctx.abortSignal?.throwIfAborted();
                return false;
              }
            }),
          );
        },
      };
    },
    { admit: workerOnly },
  );
});

function workerOnly(_params: object, principal: PiRoamPrincipal) {
  return constant(
    principal.kind === "worker"
      ? allow({ session: principal.session })
      : deny("readers-rights: a session's worker only"),
  );
}
