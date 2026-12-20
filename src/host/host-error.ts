// The host's own request-level rejection: the caller named something that does
// not exist, or asked for a step the host refuses to take. Every HTTP surface
// answers it with 400 bad-request and the generic message; the text stays in the
// log. It lives in its own module so the error classifier can recognise it
// without importing the composition root (which would pull the whole host in,
// and cycle back through the handler tables).
export class HostError extends Error {}
