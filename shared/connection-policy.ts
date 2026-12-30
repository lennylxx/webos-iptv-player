// Zero means the provider has not declared a limit. Only a confirmed
// single connection warrants replacing a player's in-flight file read.
export function connectionPolicy(limit: number) {
  return { singleConnection: limit === 1, allowSubtitleProbe: limit > 1 };
}
