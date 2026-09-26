---
name: mc-maze
description: Generate and build a maze in Minecraft Bedrock via the MCP tools. Use when the user asks for a maze/labyrinth. Produces a perfect (single-solution) maze, run-length-optimized fill commands, and a center goal marker.
---

# mc-maze

Builds a perfect maze using a randomized-DFS generator plus the `mc-build` reliability procedure.

## Steps

1. Follow **`mc-build`**: probe the build ceiling, and load the maze footprint with a `tickingarea` (preferred — no need to move anyone). Only stage a player in spectator if you want them to watch it build.
2. Choose parameters: `CELLS` (e.g. 15 → 31x31 footprint), wall height (4 typical), floor Y (under the ceiling), origin `minX/minZ`. Grid size `G = 2*CELLS+1`. Center block = `(minX + (2*(CELLS//2)+1), minZ + same)`.
3. Generate with the script below — it writes run-length-encoded `/fill ... air` carve commands and prints the footprint + center.
4. Build:
   - Floor: `/fill minX floorY minZ (minX+G-1) floorY (minZ+G-1) <material>`
   - Solid mass: `/fill minX floorY+1 minZ (minX+G-1) floorY+height (minZ+G-1) <material>`
   - Carve: issue the generated commands in batches of ~48 parallel `execute_command` calls.
5. Place a center goal: `setblock <cx> <floorY> <cz> gold_block`, plus `beacon`/`glowstone` above for visibility.
6. Restore the player to survival and `tp` them to `(cx, floorY+1, cz)`.

## Generator script

```python
import random, sys
random.seed(int(sys.argv[1]) if len(sys.argv)>1 else 42)
CELLS=15; minX=20; minZ=-246; floorY=-60; height=4
G=2*CELLS+1
g=lambda c:2*c+1
wall=[[True]*G for _ in range(G)]
seen=[[False]*CELLS for _ in range(CELLS)]
st=[(0,0)]; seen[0][0]=True; wall[g(0)][g(0)]=False
while st:
    cx,cy=st[-1]
    nb=[(cx+dx,cy+dy,dx,dy) for dx,dy in((1,0),(-1,0),(0,1),(0,-1))
        if 0<=cx+dx<CELLS and 0<=cy+dy<CELLS and not seen[cx+dx][cy+dy]]
    if nb:
        nx,ny,dx,dy=random.choice(nb); seen[nx][ny]=True
        wall[g(cx)+dx][g(cy)+dy]=False; wall[g(nx)][g(ny)]=False; st.append((nx,ny))
    else: st.pop()
wall[1][0]=False  # entrance
from collections import defaultdict
cols=defaultdict(list)
for gx in range(G):
    for gz in range(G):
        if not wall[gx][gz]: cols[minX+gx].append(minZ+gz)
cmds=[]
for x in sorted(cols):
    zs=sorted(cols[x]); i=0
    while i<len(zs):
        j=i
        while j+1<len(zs) and zs[j+1]==zs[j]+1: j+=1
        cmds.append(f"fill {x} {floorY+1} {zs[i]} {x} {floorY+height} {zs[j]} air"); i=j+1
open('/tmp/maze_cmds.txt','w').write("\n".join(cmds))
print("FOOTPRINT",minX,minZ,"to",minX+G-1,minZ+G-1)
print("CENTER",minX+g(CELLS//2),minZ+g(CELLS//2))
print("COMMANDS",len(cmds))
```

Run: `python3 script.py [seed]`. Tune `CELLS/minX/minZ/floorY/height` at the top. Optional roof: add a `/fill` of the footprint at `floorY+height+1`.
