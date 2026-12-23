#!/usr/bin/env python3
"""Measure synthetic desktop compression quality from the production VT encoder.
Requires Pillow and ffmpeg. All images are generated locally; no screen capture.
Usage: python3 scripts/quality-motion.py [output_directory]
"""
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont, ImageChops
import csv, json, math, subprocess, sys, statistics

W,H=2880,1620
WW,WH=1440,900
N=240
DIR=Path(sys.argv[1] if len(sys.argv)>1 else "target/motion-quality")
DIR.mkdir(parents=True,exist_ok=True)
FONT="/System/Library/Fonts/Menlo.ttc"

def assets():
    bg=Image.new("RGB",(3840,2160),"#1c2c47")
    d=ImageDraw.Draw(bg)
    for x in range(0,3840,640):
        for y in range(0,2160,360):
            d.rectangle((x+10,y+10,x+625,y+344), fill="#e5e7eb")
            for i in range(10):
                d.text((x+25,y+26+i*29),f"{y:04d}  {i:02d}   mirror.desktop :: status OK",font=ImageFont.truetype(FONT,22),fill="#15263a")
    win=Image.new("RGB",(1920,1200),"#fafafa")
    d=ImageDraw.Draw(win)
    d.rectangle((0,0,1920,72), fill="#222735")
    d.text((44,24),"Editor    •    Synthetic desktop quality",font=ImageFont.truetype(FONT,26),fill="#f4f4fa")
    for row in range(35):
        y=90+row*31
        d.text((24,y),f"{row+1:03d}    fn render_panel(state: &Window) -> Result<Frame> {{", font=ImageFont.truetype(FONT,23), fill="#202735")
        d.text((976,y),"// motion clarity 0123456789",font=ImageFont.truetype(FONT,23),fill="#0868b6" if row%2 else "#be364a")
    for name,img,size in [("background",bg,(W,H)),("window",win,(WW,WH))]:
        scaled=img.resize(size,Image.Resampling.LANCZOS)
        scaled.convert("RGBA").save(DIR/(name+".png"))
        (DIR/(name+".bgra")).write_bytes(scaled.convert("RGBA").tobytes("raw","BGRA"))
    return [Image.open(DIR/(n+".png")).convert("RGB") for n in ("background","window")]

def mse(a,b):
    histogram=ImageChops.difference(a,b).histogram()
    return sum((i%256)**2*n for i,n in enumerate(histogram))/(a.width*a.height*3)
def report(codec,avg):
    name=f"{codec}-{avg}"
    with (DIR/(name+".csv")).open() as f: rows=list(csv.DictReader(f))
    sizes=[int(r["bytes"]) for r in rows]
    phases={k:[] for k in ["static","drag","pre_refresh","settled"]}
    p=subprocess.Popen(["ffmpeg","-v","error","-threads","4","-i",str(DIR/(name+"."+codec)),"-f","rawvideo","-pix_fmt","rgb24","-"],stdout=subprocess.PIPE)
    for i in range(N):
        if sizes[i]>0:
            raw=p.stdout.read(W*H*3)
            assert len(raw)==W*H*3,(name,i)
            image=Image.frombytes("RGB",(W,H),raw)
        else:
            assert i>0,"first frame dropped"
        t=min(max(0,i-60),119)
        x,y=180+t*11%1120,200+t*5%420
        box=(x+40,y+90,x+1040,y+490)
        reference=window.crop((40,90,1040,490))
        decoded=image.crop(box)
        phase="static" if i<60 else "drag" if i<180 else "pre_refresh" if i<195 else "settled"
        phases[phase].append(mse(reference,decoded))
        if i in [59,135,194,239]:
            decoded.save(DIR/f"{name}-{i}.png")
            reference.save(DIR/f"reference-{i}.png")
    assert p.stdout.read(1)==b"" and p.wait()==0
    def psnr(m): return 10*math.log10(255**2/max(m,1e-9))
    return dict(codec=codec,target_mbps=[14,1.26,14] if avg=="dynamic" else avg/1000,actual_mbps=sum(sizes)*8*60/N/1e6,peak_1s_mbps=max(sum(sizes[i:i+60])*8/1e6 for i in range(N-59)),encode_ms_median=statistics.median(float(r["encode_ms"]) for r in rows),dropped_frames=sum(n==0 for n in sizes),keyframes=[int(r["seq"]) for r in rows if r["keyframe"]=="true"],crop_psnr_db={phase:round(psnr(statistics.mean(vals)),2) for phase,vals in phases.items()})
background,window=assets()
reports=[]
for codec in ["h264","hevc"]:
    for avg,maxrate in [(1260,1800),(14000,20000),("dynamic",20000)]:
        cmd=["target/release/examples/quality_motion",str(DIR),codec,str(14000 if avg=="dynamic" else avg),str(maxrate)]
        if avg=="dynamic": cmd.append("dynamic")
        subprocess.run(cmd,check=True)
        r=report(codec,avg)
        reports.append(r)
        print(json.dumps(r),flush=True)
        (DIR/"report.json").write_text(json.dumps(reports,indent=2))

# Native-pixel crops; no scaling, sharpening or interpolation.
labels=[("reference","Reference: 75% source"),("h264-1260","H.264: 1.26 Mbps"),("h264-14000","H.264: 14 Mbps"),("h264-dynamic","H.264: 14 → 1.26 → 14 Mbps"),("hevc-1260","HEVC: 1.26 Mbps"),("hevc-14000","HEVC: 14 Mbps"),("hevc-dynamic","HEVC: 14 → 1.26 → 14 Mbps")]
margin=20
cw,ch=1000,150
row_height=ch+52
sheet=Image.new("RGB",(cw*2+margin*3,row_height*len(labels)+75),"#161e2e")
draw=ImageDraw.Draw(sheet)
title=ImageFont.truetype(FONT,26)
caption=ImageFont.truetype(FONT,18)
draw.text((margin,18),"Motion (frame 135)",font=title,fill="white")
draw.text((cw+margin*2,18),"Settled (frame 239)",font=title,fill="white")
for r,(name,label) in enumerate(labels):
    for col,index in enumerate([135,239]):
        x=margin+col*(cw+margin)
        y=68+r*row_height
        draw.text((x,y),label,font=caption,fill="white")
        crop=Image.open(DIR/f"{name}-{index}.png").convert("RGB")
        sheet.paste(crop.crop((0,0,cw,ch)),(x,y+30))
sheet.save(DIR/"motion-vs-settled.png")
