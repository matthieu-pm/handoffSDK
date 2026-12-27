import { once } from "node:events"
import { createConnection, createServer, type Socket } from "node:net"

const roomId = /^[a-f0-9]{32}$/

export function endpoint(address: string) {
  const match = /^([a-z0-9.-]{1,253}):([1-9]\d{0,4})$/i.exec(address)
  if (!match || Number(match[2]) > 65535) throw new Error("Specify a relay as hostname:port.")
  return { host: match[1], port: Number(match[2]) }
}

function splice(a: Socket, b: Socket) {
  for (const [from, to] of [
    [a, b],
    [b, a],
  ]) {
    from.on("error", () => from.destroy())
    from.once("close", () => to.destroy())
    from.setTimeout(65000, () => from.destroy())
    let transferred = 0
    from.on("data", (chunk) => {
      transferred += chunk.length
      if (transferred > 26 * 1024 * 1024) from.destroy()
    })
    from.pipe(to)
  }
}

export async function relay(host = "127.0.0.1", port = 0) {
  const waiting = new Map<string, Socket>()
  const clients = new Set<Socket>()
  const server = createServer((socket) => {
    clients.add(socket)
    socket.on("error", () => socket.destroy())
    socket.once("close", () => clients.delete(socket))
    socket.setTimeout(5000, () => socket.destroy())
    socket.on("readable", register)
    function register() {
      const header: Buffer | null = socket.read(33)
      if (!header) return
      socket.off("readable", register)
      const id = header.toString("latin1", 1)
      if (header.length !== 33 || !roomId.test(id)) return socket.destroy()
      const sender = waiting.get(id)
      if (header[0] === 1 && !sender) {
        waiting.set(id, socket)
        socket.setTimeout(3605000)
        socket.once("close", () => {
          if (waiting.get(id) === socket) waiting.delete(id)
        })
        socket.write(Buffer.from([1]))
      } else if (header[0] === 2 && sender && !sender.destroyed) {
        waiting.delete(id)
        sender.write(Buffer.from([2]))
        socket.write(Buffer.from([2]))
        splice(sender, socket)
      } else socket.destroy()
    }
  })
  server.maxConnections = 256
  server.listen(port, host)
  await once(server, "listening")
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Expected a TCP listener")
  const closed = once(server, "close").then(() => undefined)
  return {
    port: address.port,
    closed,
    close() {
      if (server.listening) server.close()
      for (const client of clients) client.destroy()
    },
  }
}

function response(socket: Socket, expected: number) {
  return new Promise<void>((resolve, reject) => {
    function done(error?: Error) {
      socket.off("readable", read)
      socket.off("close", lost)
      if (error) reject(error)
      else resolve()
    }
    function lost() {
      done(new Error("Relay unavailable or pairing code expired. Start a new transfer."))
    }
    function read() {
      const value = socket.read(1)
      if (value) done(value[0] === expected ? undefined : new Error("Unexpected relay response."))
    }
    socket.once("close", lost)
    socket.on("readable", read)
    if (socket.destroyed) lost()
    else read()
  })
}

export async function joinRelay(address: string, room: string, role: 1 | 2, signal?: AbortSignal) {
  if (!roomId.test(room)) throw new Error("Invalid relay room.")
  const socket = createConnection({ ...endpoint(address), signal })
  socket.on("error", () => socket.destroy())
  const timeout = setTimeout(() => socket.destroy(), 10000)
  try {
    socket.write(Buffer.from(String.fromCharCode(role) + room))
    await response(socket, role)
    return socket
  } catch (error) {
    socket.destroy()
    throw error
  } finally {
    clearTimeout(timeout)
  }
}

export async function bridge(sender: Socket, port: number) {
  await response(sender, 2)
  splice(sender, createConnection({ host: "127.0.0.1", port }))
}
