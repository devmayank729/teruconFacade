import sys, json, os
sys.modules['modal'] = None
sys.path.insert(0, '/Users/mayank/XTRA/teruconFacade/TeruconFacade_2/backend')
import terucon_backend as T
import numpy as np
OUT = '/Users/mayank/XTRA/teruconFacade/TeruconFacade_2/server/test/golden/'
cases = {'a': dict(floors=4, width_m=14.0, w=800, h=600, seed=0, neighbour=False),
         'b': dict(floors=6, width_m=18.0, w=800, h=600, seed=2, neighbour=True),
         'c': dict(floors=3, width_m=10.0, w=800, h=600, seed=5, neighbour=False)}
eng = T.PerceptionEngine(load=False)
meta = {}
for k, c in cases.items():
    img = T.synthetic_facade(**c)
    facts = {'floors': c['floors'], 'issues': []} if k != 'c' else {}
    arrays, summary, zones = T.read_photo(eng, img, facts)
    lab = arrays['labels']; b = arrays['building']
    main = T.main_building_mask(b)
    V = arrays['v'].astype(np.float32)
    U = arrays['u'].astype(np.float32)
    # a two-plane artifact: the right 40% of the main building is offset by +2 m, like a plane switch at a corner
    V2 = V.copy(); cut = int(c['w'] * 0.6); V2[:, cut:] += 2.0
    LV = T.level_heights(V2, main)
    bl = T.building_levels(main, V)
    d = dict(img=img, labels=lab, building=b, u=U, v=V, area=arrays['area'], shading=arrays['shading'].astype(np.float32),
             main=main, V2=V2, LV=LV.astype(np.float32),
             outline=np.asarray(__import__('PIL.Image', fromlist=['x']).open(__import__('io').BytesIO(T.outline_png(zones, lab))).convert('RGBA')))
    for z, m in zones.items(): d['zone_' + z] = m
    for i, m in enumerate(T.floor_masks(b, V, summary['bands'])): d[f'floor_{i}'] = m
    np.savez_compressed(OUT + f'perception_{k}.npz', **d)
    s = json.loads(json.dumps(T.jsonable(summary)))
    meta[k] = dict(summary=s, facts=facts, case=c, width=T.building_width(U, main), levels=list(bl) if bl else None,
                   n_comp_windows=int(len(T.components(lab == T.WINDOW, 30))))
json.dump(meta, open(OUT + 'perception_meta.json', 'w'), indent=1)
print({k: (v['summary']['floors'], v['summary']['width_m'], v['summary']['height_m'], v['summary']['windows'], v['summary']['doors'], v['levels']) for k, v in meta.items()})
