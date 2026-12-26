"""Offline browser integration check. Requires Python playwright, Chromium and av.
Real Socket.IO and HTML video, isolated test frames in place of provider content.
"""
import base64
import io
import subprocess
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


# Model only the documented iframe messages.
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


# The Pro Stream fixture can only publish player events. It never consumes
# commands. This verifies that guest playback uses its own controllable frame.
PRO = """<script>
const v = document.querySelector('video');
const parts = location.pathname.split('/');
const publish = (event, fields={}) => parent.postMessage({
    type:'PLAYER_EVENT',data:{event,currentTime:v.currentTime,mtmdbId:Number(parts[2]),
    mediaType:parts[1],season:Number(parts[3]),episode:Number(parts[4]),...fields}
},'*');
for (const event of ['play','pause','seeked','ended','timeupdate']) v.addEventListener(event,()=>publish(event));
const q = new URLSearchParams(location.search);
v.addEventListener('loadedmetadata',()=>{
    if(q.has('startAt')) v.currentTime=Number(q.get('startAt'));
    if(q.get('autoplay')==='true') v.play();
});
</script>"""


def check(browser, origin):
    errors = []
    video = test_video()
    local_file = {'name':'demo.webm', 'mimeType':'video/webm',
                  'buffer':base64.b64decode(video.split('base64,',1)[1].split('"')[0])}

    def choose_file(page, selector):
        with page.expect_file_chooser() as chooser:
            page.locator(selector).click()
        chooser.value.set_files(local_file)

    def visit(width, link):
        page = browser.new_page()
        page.set_viewport_size({'width':width, 'height':840})
        page.set_default_timeout(7000)
        page.on('pageerror', lambda error: errors.append(str(error)))

        def handle(route):
            domain = urlsplit(route.request.url).hostname
            body = video + {'embed.vidrift.net':OMNI, 'vidlink.pro':PRO}.get(domain, '')
            route.fulfill(content_type='text/html', body=body)
        page.route('https://**/*', handle)
        page.goto(link)
        page.locator('#start').click()
        page.locator('#sources [aria-pressed=true]').wait_for()
        is_host = '#join=' not in link
        assert page.locator('[data-source]:visible').count() == (3 if is_host else 2)
        assert page.locator('[data-source=pro]').is_visible() == is_host
        assert page.evaluate('document.documentElement.scrollWidth<=innerWidth')
        assert page.locator('#resync').count() == 0
        return page

    def player(page, key):
        page.locator(f'[data-source="{key}"][aria-pressed=true][data-sync=ready]').wait_for(timeout=18000)
        if key == 'local':
            assert page.locator('iframe').count() == 0
            return page
        assert page.locator('iframe').count() == 1
        return page.locator('#screen iframe').element_handle().content_frame()

    def position(frame):
        return frame.evaluate("document.querySelector('video').currentTime")

    def wait(frame, expr):
        frame.wait_for_function("() => {const v=document.querySelector('video');return " + expr + "}")

    def command(frame, expr):
        frame.evaluate("v => " + expr, frame.query_selector('video'))

    for route in ('movie/123','tv/123/2/3'):
        host = visit(1366, origin+'/party.html#'+route)
        guest = visit(320, host.url)
        host.locator('[data-source=pro]').click()
        pro = host.locator('iframe[src*="vidlink.pro"]')
        pro.wait_for()
        h = pro.element_handle().content_frame()
        wait(h, 'v.readyState>=2')
        assert urlsplit(h.url).path == '/'+route
        command(h, 'v.play()')
        player(host,'pro')
        g = player(guest,'omni')
        assert urlsplit(g.url).hostname == 'embed.vidrift.net'
        wait(g, '!v.paused')
        command(h, 'v.currentTime=19')
        wait(g, 'v.currentTime>=18.9')
        command(h, 'v.pause()')
        wait(g, 'v.paused')
        command(h, 'v.currentTime=11')
        wait(g, 'Math.abs(v.currentTime-11)<.1')
        late = visit(768, host.url)
        follower = player(late,'omni')
        wait(follower, 'v.paused && Math.abs(v.currentTime-11)<.1')
        command(h, 'v.play()')
        for frame in (g,follower):
            wait(frame, '!v.paused')
            assert abs(position(h)-position(frame)) < .3
        # A host reconnect has to re-create its read-only iframe.
        session = host.context.new_cdp_session(host)
        session.send('Network.enable')
        conditions = {'latency':0,'downloadThroughput':-1,'uploadThroughput':-1}
        session.send('Network.emulateNetworkConditions', dict(conditions, offline=True))
        host.locator('#connection.live').wait_for(state='detached')
        wait(g, 'v.paused')
        session.send('Network.emulateNetworkConditions', dict(conditions, offline=False))
        host.locator('#connection.live').wait_for()
        pro.wait_for()
        h = pro.element_handle().content_frame()
        wait(h, 'v.readyState>=2 && v.currentTime>=10')
        command(h, 'v.play()')
        wait(g, '!v.paused')
        host.locator('[data-source=omni]').click()
        player(host,'omni')
        wait(g, '!v.paused && v.currentTime>=10')
        for page in (host,guest,late):
            page.close()
        print('Pro Stream host + OmniPlay guests OK',route,flush=True)

    host = visit(1366, origin+'/party.html#movie/123')
    guest = visit(320, host.url)
    session = guest.context.new_cdp_session(guest)
    session.send('Network.enable')
    for key in ('omni','local'):
        if key == 'local':
            choose_file(host, '[data-source=local]')
            choose_file(guest, '#screen button')
        else:
            host.locator('[data-source=omni]').click()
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

    late = visit(768, host.url)
    choose_file(late, '#screen button')
    follower = player(late,'local')
    wait(follower, '!v.paused && v.currentTime>30')
    assert abs(position(h)-position(follower)) < .3
    host.locator('[data-source=omni]').click()
    h, g = player(host,'omni'), player(guest,'omni')
    wait(g, '!v.paused && v.currentTime>30')
    assert abs(position(h)-position(g)) < .3
    player(late,'omni')
    host.locator('#leave').click()
    host.locator('#askOk').click()
    guest.get_by_text('Party closed',exact=True).wait_for()
    assert not errors, errors
    print('Local late join, return to OmniPlay and host close OK')


def main():
    proc = subprocess.Popen(['node','-e',SERVER], cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    try:
        origin = 'http://127.0.0.1:'+proc.stdout.readline().decode().strip()
        with sync_playwright() as pw:
            browser = pw.chromium.launch(channel='chromium', args=['--autoplay-policy=no-user-gesture-required'])
            try:
                check(browser,origin)
            finally:
                browser.close()
    finally:
        proc.stdin.close()
        proc.wait(timeout=6)


if __name__ == '__main__':
    main()
