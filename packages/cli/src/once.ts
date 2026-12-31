// Reads made once for what they depend on: a question gone back to, and answered again, reads nothing anew.

/** `read`, made once for each `keyOf` its argument; one that fails is made again when it is asked for again. */
export function onceBy<Argument, Value>(keyOf: (argument: Argument) => string, read: (argument: Argument) => Promise<Value>): (argument: Argument) => Promise<Value> {
  const reads = new Map<string, Promise<Value>>();

  return (argument) => {
    const key = keyOf(argument);
    const made = reads.get(key) ?? read(argument);

    reads.set(key, made);
    made.catch(() => reads.delete(key));

    return made;
  };
}

/** `read`, made once, when it is first asked for. */
export function once<Value>(read: () => Promise<Value>): () => Promise<Value> {
  const reads = onceBy<null, Value>(() => "", read);

  return () => reads(null);
}
