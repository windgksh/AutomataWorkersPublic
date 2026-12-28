"""OpenSSH forced command. Neither the destination nor the command is client-controlled."""

import os
import selectors
import socket
import sys

destination = {"worker": "queue.sock", "console": "http.sock"}[sys.argv[1]]
with (
    socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as peer,
    selectors.DefaultSelector() as events,
):
    peer.connect("/run/aw-main/" + destination)
    events.register(0, selectors.EVENT_READ)
    events.register(peer, selectors.EVENT_READ)
    while True:
        for key, _ in events.select():
            if key.fd == 0:
                data = os.read(0, 65536)
                if not data:
                    events.unregister(0)
                    peer.shutdown(socket.SHUT_WR)
                else:
                    peer.sendall(data)
            else:
                data = peer.recv(65536)
                if not data:
                    sys.exit(0)
                sys.stdout.buffer.write(data)
                sys.stdout.buffer.flush()
