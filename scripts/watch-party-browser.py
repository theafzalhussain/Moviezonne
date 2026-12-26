"""Offline browser integration check. Requires Python playwright, Chromium and av.
Real Socket.IO and HTML video, isolated test frames in place of provider content.
"""
import base64
import io
import shutil
import subprocess
import tempfile
from pathlib import Path
from urllib.parse import urlsplit

import av
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
SERVER = """
const app = require('express')();
app.use('/api/tmdb/', (req,res) => res.json({title:'Demo'}));
app.use(require('express').static('.'));
const server = app.listen(0,'127.0.0.1',()=>console.log(server.address().port));
require('./party-node').attachParty(server);
process.stdin.resume();
process.stdin.on('end',()=>process.exit());
"""


def test_video():
    # A tiny synthetic, silent 60-second WebM with changing luminance.
    output = io.BytesIO()
    with av.open(output, 'w', format='webm') as mux:
        stream = mux.add_stream('libvpx', rate=10)
        stream.width, stream.height, stream.pix_fmt = 160, 90, 'yuv420p'
        stream.gop_size = 10
        for tick in range(600):
            frame = av.VideoFrame(160, 90, 'yuv420p')
            for plane, value in zip(frame.planes, (35 + tick % 165, 120, 110)):
                plane.update(bytes([value]) * plane.buffer_size)
            frame.pts = tick
            mux.mux(stream.encode(frame))
        mux.mux(stream.encode())
    return '<video controls src="data:video/webm;base64,' + base64.b64encode(output.getvalue()).decode() + '"></video>'


# Model the documented iframe messages only. Other players use the actual
# unpacked extension with their HTML video and no injected controls in the page.
OMNI = """<script>
const v = document.querySelector('video');
const report = () => parent.postMessage({type:'vidrift:state',tmdbId:123,
    currentTime:v.currentTime,paused:v.paused,speed:v.playbackRate},'*');
for (const event of ['play','pause','seeked','ratechange','loadedmetadata']) v.addEventListener(event,report);
onmessage = ({data:d}) => {
    if (d.type==='vidrift:resume') v.currentTime=d.currentTime;
    if (d.type==='vidrift:set') v.playbackRate=d.speed;
    if (d.type==='vidrift:play') v.play();
    if (d.type==='vidrift:pause') v.pause();
    if (d.type==='vidrift:get-state') report();
};
</script>"""


def check(browser, origin):
    errors = []
    video = test_video()
    unavailable = set()

    def visit(width, link):
        page = browser.new_page()
        page.set_viewport_size({'width':width, 'height':840})
        page.set_default_timeout(7000)
        page.on('pageerror', lambda error: errors.append(str(error)))

        def handle(route):
            domain = urlsplit(route.request.url).hostname
            body = video + (OMNI if domain == 'embed.vidrift.net' else '')
            if (width, domain) in unavailable:
                body = '<p>Player unavailable</p>'
            route.fulfill(content_type='text/html', body=body)
        page.route('https://**/*', handle)
        page.goto(link)
        page.locator('#start').click()
        page.locator('#screen iframe').wait_for()
        assert page.locator('[data-source]:visible').count() == 6
        assert page.locator('#picker, [data-source=pro], [data-source=local]').count() == 0
        assert page.evaluate('document.documentElement.scrollWidth<=innerWidth')
        assert page.locator('#resync').count() == 0
        return page

    def player(page, key):
        page.locator(f'[data-source="{key}"][aria-pressed=true][data-sync=ready]').wait_for(timeout=18000)
        assert page.locator('iframe').count() == 1
        return page.locator('#screen iframe').element_handle().content_frame()

    def position(frame):
        return frame.evaluate("document.querySelector('video').currentTime")

    def wait(frame, expr):
        frame.wait_for_function("() => {const v=document.querySelector('video');return " + expr + "}")

    def command(frame, expr):
        frame.evaluate("v => " + expr, frame.query_selector('video'))

    host = visit(1366, origin+'/party.html#movie/123')
    guest = visit(320, host.url)
    session = browser.new_cdp_session(guest)
    session.send('Network.enable')
    for key in ('omni','flicky','ultra','multi','phantom','hindi'):
        host.locator(f'[data-source="{key}"]').click()
        h, g = player(host,key), player(guest,key)
        wait(h, 'v.readyState>=2')
        wait(g, 'v.readyState>=2')
        command(h, 'v.play()')
        wait(g, '!v.paused')
        command(h, 'v.currentTime=16')
        wait(g, 'v.currentTime>=15.9 && !v.paused')
        host.wait_for_timeout(750)
        drift = abs(position(h)-position(g))
        assert drift < .25, (key,drift)
        command(g, 'v.currentTime=1')
        wait(g, 'v.currentTime>16')
        command(h, 'v.playbackRate=1.5')
        wait(g, 'v.playbackRate>1.4')
        command(h, 'v.pause()')
        wait(g, 'v.paused')
        host.wait_for_timeout(250)
        assert abs(position(h)-position(g)) < .12
        command(h, 'v.currentTime=5')
        wait(g, 'Math.abs(v.currentTime-5)<.09')
        command(h, 'v.playbackRate=1')
        command(h, 'v.play()')
        wait(g, '!v.paused && v.playbackRate<1.1')
        text = 'check '+key
        guest.fill('#message',text)
        host.locator('#typing.active').wait_for()
        guest.press('#message','Enter')
        host.locator('#messages').get_by_text(text, exact=True).wait_for()
        host.locator('#typing.active').wait_for(state='detached')
        # Disconnect just the guest. The host must continue and a seek made
        # while offline must be included in the guest's next room snapshot.
        conditions = {'latency':0,'downloadThroughput':-1,'uploadThroughput':-1}
        session.send('Network.emulateNetworkConditions', dict(conditions, offline=True))
        guest.locator('#connection.live').wait_for(state='detached')
        command(h, 'v.currentTime=30')
        wait(h, '!v.paused && v.currentTime>30.45')
        session.send('Network.emulateNetworkConditions', dict(conditions, offline=False))
        guest.locator('#connection.live').wait_for()
        wait(g, '!v.paused && v.currentTime>30 && v.videoWidth>0')
        host.wait_for_timeout(600)
        assert abs(position(h)-position(g)) < .25
        print(key, 'play, seek, rate, pause, resume, chat, reconnect OK. Sample drift',round(drift,3), flush=True)

    # Guest loses its own controls, then the host tries an unreachable embed.
    unavailable.add((320,'www.viduki.net'))
    guest.locator('[data-source=ultra]').click()
    guest.locator('iframe[src*="viduki"]').wait_for()
    g = player(guest,'omni')
    assert not h.is_detached()
    wait(g, '!v.paused && v.currentTime>8')
    assert abs(position(h)-position(g)) < .3
    unavailable.add((1366,'player.vidzee.wtf'))
    host.locator('[data-source=flicky]').click()
    host.locator('iframe[src*="vidzee"]').wait_for()
    h, g = player(host,'omni'), player(guest,'omni')
    wait(g, '!v.paused && v.currentTime>8')
    assert abs(position(h)-position(g)) < .3
    host.locator('#leave').click()
    host.locator('#askOk').click()
    guest.get_by_text('Party closed',exact=True).wait_for()
    assert not errors, errors
    print('Guest fallback, room fallback and host close OK')


def main():
    proc = subprocess.Popen(['node','-e',SERVER], cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    try:
        origin = 'http://127.0.0.1:'+proc.stdout.readline().decode().strip()
        with tempfile.TemporaryDirectory() as tmp, sync_playwright() as pw:
            folder = shutil.copytree(ROOT/'party-bridge', Path(tmp)/'helper')
            src = folder/'controls.js'
            src.write_text(src.read_text().replace('http://localhost:3001',origin))
            browser = pw.chromium.launch_persistent_context('', channel='chromium', headless=True, args=[
                '--autoplay-policy=no-user-gesture-required', '--disable-extensions-except='+str(folder),
                '--load-extension='+str(folder)])
            try:
                check(browser,origin)
            finally:
                browser.close()
    finally:
        proc.stdin.close()
        proc.wait(timeout=6)


if __name__ == '__main__':
    main()
