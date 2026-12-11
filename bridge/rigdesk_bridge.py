#!/usr/bin/env python3
"""
Rig Desk bridge: iFacialMocap (iPad/iPhone) -> this phone -> Rig Desk in the browser.

iFacialMocap sends face data over UDP, which web pages cannot receive.
This script listens for it and passes it to Rig Desk over a local WebSocket.

Run in Termux:   python rigdesk_bridge.py
Then in Rig Desk: Track -> Source: iFacialMocap -> type the iPad's IP -> Connect.

No extra packages needed (Python standard library only).
"""
import asyncio, base64, hashlib, json, socket, struct, sys, time

IFM_PORT = 49983                 # iFacialMocap's port (on both devices)
WS_HOST, WS_PORT = "127.0.0.1", 8766
START = b"iFacialMocap_sahuasouryya9218sauhuiayeta91555dy3719|sendDataVersion=v2"
GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

clients = set()
state = {"ipad": None, "last": 0.0, "packets": 0, "udp": None}


def local_ips():
    ips = set()
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("10.255.255.255", 1))
        ips.add(s.getsockname()[0])
        s.close()
    except OSError:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ips.add(info[4][0])
    except OSError:
        pass
    return sorted(i for i in ips if not i.startswith("127."))


class Udp(asyncio.DatagramProtocol):
    def connection_made(self, transport):
        state["udp"] = transport

    def datagram_received(self, data, addr):
        state["last"] = time.time()
        state["packets"] += 1
        if state["ipad"] is None:
            state["ipad"] = addr[0]
            print(f"[bridge] receiving face data from {addr[0]}")
        text = data.decode("utf-8", "ignore")
        for c in list(clients):
            c.send_text(text)


def ask_ipad(ip):
    t = state["udp"]
    if t and ip:
        try:
            t.sendto(START, (ip, IFM_PORT))
        except OSError as e:
            print(f"[bridge] could not reach {ip}: {e}")


class WsClient:
    def __init__(self, writer):
        self.w = writer
        self.busy = False

    def send_text(self, text):
        if self.busy or self.w.is_closing():
            return  # drop old frames instead of building a backlog
        payload = text.encode("utf-8")
        n = len(payload)
        head = bytes([0x81, n]) if n < 126 else (bytes([0x81, 126]) + struct.pack(">H", n) if n < 65536 else bytes([0x81, 127]) + struct.pack(">Q", n))
        self.w.write(head + payload)
        if self.w.transport.get_write_buffer_size() > 65536:
            self.busy = True
            asyncio.ensure_future(self._drain())

    async def _drain(self):
        try:
            await self.w.drain()
        finally:
            self.busy = False


async def read_frame(reader):
    b1, b2 = await reader.readexactly(2)
    op, masked, n = b1 & 0x0F, b2 & 0x80, b2 & 0x7F
    if n == 126:
        n = struct.unpack(">H", await reader.readexactly(2))[0]
    elif n == 127:
        n = struct.unpack(">Q", await reader.readexactly(8))[0]
    mask = await reader.readexactly(4) if masked else b"\0\0\0\0"
    data = bytearray(await reader.readexactly(n))
    for i in range(n):
        data[i] ^= mask[i % 4]
    return op, bytes(data)


async def handle(reader, writer):
    try:
        request = await reader.readuntil(b"\r\n\r\n")
    except Exception:
        writer.close()
        return
    headers = {}
    for line in request.decode("latin1").split("\r\n")[1:]:
        if ":" in line:
            k, v = line.split(":", 1)
            headers[k.strip().lower()] = v.strip()
    key = headers.get("sec-websocket-key")
    if not key:
        body = b"Rig Desk bridge is running. Open Rig Desk -> Track -> iFacialMocap."
        writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: %d\r\n\r\n" % len(body) + body)
        await writer.drain()
        writer.close()
        return
    accept = base64.b64encode(hashlib.sha1((key + GUID).encode()).digest()).decode()
    writer.write(("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                  f"Sec-WebSocket-Accept: {accept}\r\n\r\n").encode())
    await writer.drain()
    client = WsClient(writer)
    clients.add(client)
    print("[bridge] Rig Desk connected")
    client.send_text(json.dumps({"bridge": "rigdesk", "ips": local_ips(), "port": IFM_PORT}))
    try:
        while True:
            op, data = await read_frame(reader)
            if op == 8:
                break
            if op == 9:  # ping
                writer.write(bytes([0x8A, len(data)]) + data)
                continue
            if op == 1:
                try:
                    msg = json.loads(data.decode("utf-8"))
                except ValueError:
                    continue
                if msg.get("cmd") == "start" and msg.get("ip"):
                    state["ipad"] = msg["ip"].strip()
                    print(f"[bridge] asking {state['ipad']} for face data")
                    ask_ipad(state["ipad"])
    except (asyncio.IncompleteReadError, ConnectionError):
        pass
    finally:
        clients.discard(client)
        writer.close()
        print("[bridge] Rig Desk disconnected")


async def keep_asking():
    # iFacialMocap stops sending if the app restarts; ask again whenever data goes quiet
    while True:
        await asyncio.sleep(3)
        if state["ipad"] and time.time() - state["last"] > 3 and clients:
            ask_ipad(state["ipad"])


async def main():
    loop = asyncio.get_running_loop()
    try:
        await loop.create_datagram_endpoint(Udp, local_addr=("0.0.0.0", IFM_PORT))
    except OSError as e:
        print(f"[bridge] port {IFM_PORT} is busy ({e}). Close other copies of this script and try again.")
        sys.exit(1)
    server = await asyncio.start_server(handle, WS_HOST, WS_PORT)
    print("Rig Desk bridge is running.")
    print(f"  This phone's IP: {', '.join(local_ips()) or 'unknown'}  (iFacialMocap port {IFM_PORT})")
    print("  Now open Rig Desk -> Track -> Source: iFacialMocap and press Connect.")
    print("  Keep this window open. Stop with Ctrl+C.")
    asyncio.ensure_future(keep_asking())
    async with server:
        await server.serve_forever()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print("\nBridge stopped.")
