/** Sets variables of this process for one test; git in the runner inherits them as a daemon's would. */
export async function withEnv(set: Readonly<Record<string, string | undefined>>, fn: () => Promise<void>): Promise<void> {
  const saved = Object.fromEntries(Object.keys(set).map((key) => [key, process.env[key]]));
  const apply = (values: Readonly<Record<string, string | undefined>>) => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  apply(set);
  try {
    await fn();
  } finally {
    apply(saved);
  }
}
