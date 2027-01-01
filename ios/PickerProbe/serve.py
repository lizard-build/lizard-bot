# Test page server: prints what the page reports.
import http.server, sys, time, urllib.parse
PAGE = b'''<!doctype html><meta name=viewport content="width=device-width"><body style="background:#135;color:#fff;font:30px sans-serif">
<input id=f type=file multiple style="display:none"><button id=b style="position:fixed;left:0;top:200px;width:100vw;height:300px;background:#a33">file</button><textarea id=t style="position:fixed;left:0;top:80px;width:100vw;height:80px;font-size:20px"></textarea><p id=o>start</p><script>
const say=(t)=>{document.getElementById("o").textContent=t;fetch("/say?"+encodeURIComponent(t+" hidden="+document.hidden))};
window.__botKeyboard=(h)=>say("KEYBOARD "+h+" of "+innerHeight+" focus="+document.activeElement.tagName);
say("load ios="+!!window.__botIOS);
document.addEventListener("visibilitychange",()=>say("visibility"));
addEventListener("blur",()=>say("blur"));addEventListener("focus",()=>say("focus"));addEventListener("pagehide",()=>say("pagehide"));
b.onclick=()=>f.click();t.focus();f.addEventListener("click",()=>say("click"));f.addEventListener("cancel",()=>say("cancel"));
f.addEventListener("change",async()=>{const x=f.files[0];setTimeout(()=>{t.focus();say("focused by code")},150);say("change "+x.name+" "+x.type+" "+x.size);const i=new Image();i.onload=()=>say("decoded "+i.width+"x"+i.height);i.onerror=()=>say("no decode");i.src=URL.createObjectURL(x)});
setInterval(()=>fetch("/say?tick"),5000);
</script>'''
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        if u.path == "/say":
            if u.query != "tick": print(time.strftime("PROBE %T"), urllib.parse.unquote(u.query), flush=True)
            self.send_response(204); self.end_headers(); return
        if u.path == "/kill":
            import subprocess
            print(time.strftime("PROBE %T"), "KILL", subprocess.run("pkill -9 -f WebKit.WebContent; echo $?", shell=True, capture_output=True, text=True).stdout.strip(), flush=True)
            self.send_response(204); self.end_headers(); return
        self.send_response(200); self.send_header("Content-Type", "text/html"); self.end_headers(); self.wfile.write(PAGE)
    def log_message(self, *a): pass
http.server.ThreadingHTTPServer(("127.0.0.1", 18930), H).serve_forever()
