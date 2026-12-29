/** What a session's worker asks the server when a person downloads a chat. */
import {
  arr,
  bool,
  method,
  obj,
  PersonId,
  Server,
  SessionId,
  str,
  unknown,
} from "@earendil-works/pi-roam/v1";
import { navigateTreePlugin } from "./plugin.ts";

/** At most this many mentions in one question. */
export const MENTIONS_MAX = 100;

/**
 * Whether a person may read now what a message of the session mentions, one
 * answer per mention, in order. A worker reads as its agents, never as a
 * person, so only the server can tell. For a session's own worker, about
 * people who have a role in that session.
 */
export const ReadersRights = navigateTreePlugin.remote("readers-rights", {
  version: 1,
  params: {},
  hostAddress: () => Server(),
  admission: obj({ session: SessionId }),
  methods: {
    mayRead: method(
      obj({
        person: PersonId,
        mentions: arr(obj({ type: str({ max: 200 }), subject: unknown() }), {
          max: MENTIONS_MAX,
        }),
      }),
      arr(bool()),
    ),
  },
});
