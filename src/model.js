export function parseRef(value) {
  if (typeof value !== "string" || !/^[^/#\s]+(?:\/[^/#\s]+)+(?:#[^/#\s]+)?$/u.test(value)) {
    throw new Error("Expected provider/model or provider/model#variant")
  }
  const [path, variant] = value.split("#")
  const slash = path.indexOf("/")
  return { providerID: path.slice(0, slash), id: path.slice(slash + 1), ...(variant && { variant }) }
}

export const key = ref => ref.providerID + "/" + ref.id
export const label = ref => key(ref) + (ref.variant ? "#" + ref.variant : "")

export function sameModel(a, b) {
  return a && b && a.providerID === b.providerID && a.id === b.id &&
    (a.variant ?? "default") === (b.variant ?? "default")
}
