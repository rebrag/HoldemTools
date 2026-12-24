// src/lib/failureReason.ts
// The second line of a failure toast: WHY the request failed, in a sentence a
// person can read, or nothing. One definition, so every page words a failed
// request the same way:
//
//   if (!res.ok) throw httpFailure(res.status);
//   ...
//   } catch (e) {
//     toast.error("Could not save the session", { description: failureReason(e) });
//   }
//
// Pure (no React, no API client), like lib/toast.ts.

/** What to throw for a request the server answered with an error status. */
export const httpFailure = (status: number): Error =>
  new Error(`The server returned an error (${status}).`);

/** The browser's own text for a request that never got an answer. */
const NO_ANSWER = /failed to fetch|load failed|networkerror|network request failed/i;

/**
 * An error as the line under "Could not ...", or undefined when it has nothing
 * a person should read:
 * - a request that never got an answer is reworded (the browser says "Failed
 *   to fetch" or "Load failed");
 * - a response body that is not prose - a JSON problem document, an HTML error
 *   page, anything long - is left out, since the first line already says what
 *   failed;
 * - anything else is the error's own message as a sentence: a capital (the API
 *   writes "name is required.") and a full stop.
 */
export function failureReason(e: unknown): string | undefined {
  if (!(e instanceof Error)) return undefined;
  const text = e.message.trim();
  if (e instanceof TypeError && NO_ANSWER.test(text)) {
    return "The server could not be reached. Check your connection and try again.";
  }
  if (!text || text.length > 200 || /^[{[<]/.test(text)) return undefined;
  const capped = text[0].toUpperCase() + text.slice(1);
  return /[.!?]$/.test(capped) ? capped : `${capped}.`;
}
