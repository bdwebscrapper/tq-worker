#!/usr/bin/env python3
# Streams ONE file of a torrent in order with libtorrent, for files bigger than the runner disk.
# Only a moving window of pieces is wanted at a time; the Node worker uploads the finished front of the file to Drive, frees that
# disk space (punch hole) and tells us how far it got, so the window moves on. Download only: the upload rate is capped very low.
#   python3 bigStream.py <torrent> <save_dir> <file_index> <start_offset> <window_bytes>
# stdout: one JSON line per second {"frontier": bytes ready from the start of the file, "rate": B/s, "peers": n, "done": bool}
# stdin:  "U <bytes uploaded>" moves the window; "Q" quits.
import json
import os
import sys
import threading
import time

import libtorrent as lt


def main():
    tp, save, idx, start, window = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4]), int(sys.argv[5])
    ti = lt.torrent_info(tp)
    fs = ti.files()
    foff, fsize, pl, n = fs.file_offset(idx), fs.file_size(idx), ti.piece_length(), ti.num_pieces()
    first, last = foff // pl, (foff + fsize - 1) // pl
    wpieces = max(4, window // pl)

    ses = lt.session({
        'listen_interfaces': '0.0.0.0:6881,[::]:6881',
        'enable_dht': True, 'enable_lsd': True, 'enable_upnp': False, 'enable_natpmp': False,
        'upload_rate_limit': 8 * 1024,  # download only: give peers the bare minimum
        'connections_limit': 300, 'alert_mask': 0,
        # keep peers while the current window is complete and waiting for the upload; otherwise the swarm is lost between windows
        'close_redundant_connections': False, 'min_reconnect_time': 5,
    })
    p = lt.add_torrent_params()
    p.ti = ti
    p.save_path = save
    p.storage_mode = lt.storage_mode_t.storage_mode_sparse
    prio = [0] * fs.num_files()
    prio[idx] = 4
    p.file_priorities = prio
    h = ses.add_torrent(p)
    h.set_flags(lt.torrent_flags.sequential_download)
    test_peer = os.environ.get('BIGSTREAM_PEER')  # tests: connect to a local seeder

    state = {'uploaded': start, 'quit': False, 'ws': -1}

    def reader():
        for line in sys.stdin:
            line = line.strip()
            if line == 'Q':
                state['quit'] = True
                return
            if line.startswith('U '):
                try:
                    state['uploaded'] = max(state['uploaded'], int(line[2:]))
                except ValueError:
                    pass
        state['quit'] = True

    threading.Thread(target=reader, daemon=True).start()

    cursor = max(first, (foff + start) // pl)
    while not state['quit']:
        ws = max(first, (foff + state['uploaded']) // pl)
        if ws != state['ws']:
            state['ws'] = ws
            pr = [0] * n
            for i in range(ws, min(last, ws + wpieces - 1) + 1):
                pr[i] = 7
            h.prioritize_pieces(pr)
            # a finished window drops seed connections; ask the swarm again so the next window gets peers fast
            try:
                h.force_reannounce()
                h.force_dht_announce()
            except Exception:
                pass
            if test_peer:
                ip, port = test_peer.rsplit(':', 1)
                h.connect_peer((ip, int(port)))
        while cursor <= last and h.have_piece(cursor):
            cursor += 1
        frontier = fsize if cursor > last else max(start, min(fsize, cursor * pl - foff))
        s = h.status()
        if test_peer and s.num_peers == 0:
            ip, port = test_peer.rsplit(':', 1)
            h.connect_peer((ip, int(port)))
        print(json.dumps({'frontier': frontier, 'rate': s.download_payload_rate, 'peers': s.num_peers, 'done': frontier >= fsize}), flush=True)
        time.sleep(1)
    ses.remove_torrent(h)


if __name__ == '__main__':
    main()
