import sys, json, os, random, copy
sys.modules['modal'] = None
sys.path.insert(0, '/Users/mayank/XTRA/teruconFacade/TeruconFacade_2/backend')
import terucon_backend as T
import numpy as _np

# The original breaks exact score ties with np.argsort(kind='quicksort')[::-1], whose order depends on the numpy build and
# CPU. The Node port breaks them deterministically (earlier catalogue entry first). Make the golden generator do the same,
# so the two can be compared exactly.
_orig_argsort = _np.argsort
def _argsort(a, axis=-1, kind=None, order=None, **kw):
    if axis is None:
        flat = _np.rint(_np.asarray(a).ravel() * 1e9)  # scores within 1e-9 are ties, as in the Node port
        return _np.lexsort((-_np.arange(flat.size), flat))  # ascending score, then descending index; [::-1] => lowest index first
    return _orig_argsort(a, axis=axis, kind=kind, order=order, **kw)
_np.argsort = _argsort
R = random.Random(20261129)
cat = T.default_catalogue()
ids = [p['id'] for s in cat['systems'] for p in s['products']]
nonglass = [k for k in T.SYSTEM_INFO if k != 'glass']
purposes = [('commercial', 'Business centre'), ('commercial', 'Retail showroom'), ('hospitality', 'Hotel'), ('residential', 'Villa'),
            ('institutional', 'School'), ('industrial', 'Factory'), ('residential', 'Apartment block'), ('commercial', 'Bank branch')]
looks_all = ['warm', 'cool', 'natural', 'earthy', 'bold', 'light', 'airy', 'dark', 'moody', 'industrial', 'classic', 'sleek',
             'panels', 'glass', 'stone', 'timber', 'metal fins', 'perforated screen', 'terracotta', 'brick', 'jaali']
avoid_all = ['mirror', 'gloomy', 'loud', 'busy', 'commercial', 'joints', 'heavy', 'overdone', 'Too much mirror glass', 'no pink please']
hexes = ['#3E3C3D', '#D7D1C7', '#A9744A', '#B5653D', '#2B2C2E', '#C9B48D', '#8A9A84', '#F1EFEA']
cases = []
def mkbrief(i):
    b = {'schema': 'brief.v1', 'door': R.choice(['D1', 'D2', 'D3'])}
    pt, ps = R.choice(purposes); b['purpose'] = {'type': pt, 'subtype': ps}
    b['budget'] = {'tier': R.choice([0, 1, 1, 2, 3, None]), 'magnitude': 45, 'unsure': R.random() < 0.15}
    if R.random() < 0.6: b['systems'] = [{'key': k, 'sub': None} for k in R.sample(nonglass + ['glass'], R.randint(1, 3))]
    if R.random() < 0.5: b['looks'] = R.sample(looks_all, R.randint(1, 3))
    if R.random() < 0.5: b['avoid'] = R.sample(avoid_all, R.randint(1, 3))
    if R.random() < 0.4: b['colours'] = {'palette': R.choice([None, 'warm-minimal', 'charcoal', 'earth']),
        'primary': R.choice([None, {'hex': R.choice(hexes), 'code': None}, {'hex': '#D7D1C7', 'code': 'TIPL-SB826'}]),
        'secondary': R.choice([None, {'hex': R.choice(hexes), 'code': None}]), 'tertiary': R.choice([None, {'hex': R.choice(hexes), 'code': None}])}
    if R.random() < 0.25: b['swatches'] = {R.choice(['acp', 'wood', 'stone']): R.choice(['TIPL-SB826', 'WD-TEAK', 'ST-SANDSTONE'])}
    if R.random() < 0.2: b['zone_assignment'] = {'upper': R.choice(['acp', 'stone']), 'ground': R.choice(['stone', 'acp'])}
    if R.random() < 0.3: b['makeover'] = R.choice(['replace', 'overclad', 'accent'])
    if R.random() < 0.3: b['pattern'] = R.choice(['horizontal', 'vertical', 'none'])
    if R.random() < 0.3: b['finish'] = R.choice(['matte', 'satin', 'metallic', 'natural', 'brushed'])
    if R.random() < 0.3: b['glass'] = {'share': R.choice(['min', 'balanced', 'max']), 'appearance': R.choice(['clear', 'tinted', 'reflective']), 'tint': R.choice(['grey', 'blue', 'bronze', None])}
    if R.random() < 0.3: b['highlight'] = {'entrance': R.random() < 0.5, 'crown': R.random() < 0.5}
    if R.random() < 0.3: b['notes'] = R.choice(['keep the ground floor simple', 'warm "wood" at the entrance\n\tplease', 'x' * 500])
    if R.random() < 0.2: b['specs'] = {'acp': {'groove': R.choice(['10', 12, 0, 'abc', 80])}}
    if R.random() < 0.2: b['existing_windows'] = R.choice(['keep', 'replace', 'frame'])
    return b
for i in range(60):
    b = mkbrief(i)
    sid = '%032x' % R.getrandbits(128)
    sess = {'_id': sid}
    if R.random() < 0.3:
        b['reference'] = {'id': 'rf_1', 'transfer': R.choice([None, [], ['palette'], ['materials', 'pattern'], 'vibe', ['framing']])}
        sess['reference'] = {'read': {'palette': ['#B5653D', '#E3DDD1'], 'style': 'contemporary', 'systems': [{'key': R.choice(nonglass), 'sub': None}],
                                       'finish': 'matte', 'pattern': R.choice(['horizontal', 'vertical', 'none']), 'has_glass': False}}
    elif R.random() < 0.15:
        b['reference'] = {'gallery_id': 'wood-stone', 'transfer': ['palette', 'materials']}
        sess['reference'] = {'read': cat['gallery'][1]['read']}
    pre = None
    if R.random() < 0.5:   # a session that already has a reel with reactions, maybe an adopted idea
        ctx0 = T.design_context(b, cat, sess)
        items = T.plan_reel(b, cat, ctx0, seed=sid)
        for n, it in enumerate(items):
            it['reel_id'] = f'reel_fixed{i}_{n}'
            it['reaction'] = R.choice([None, 'like', 'not', None])
        sess['reel'] = {'items': {it['reel_id']: it for it in items}, 'order': [it['reel_id'] for it in items]}
        if R.random() < 0.4:
            it = R.choice(items); sess['adopted'] = {it['style']: it['reel_id']}
    ctx = T.design_context(b, cat, sess)
    finals = T.plan_finals(b, cat, ctx)
    reel1 = T.plan_reel(b, cat, ctx, seed=sid)
    reel2 = T.plan_reel(b, cat, ctx, taken=[finals[v] for v in T.VARIANTS], shown=[f['move'] for f in finals.values()], seed=sid)
    for r in reel1 + reel2: r.pop('reel_id')
    cases.append({'brief': b, 'session': sess, 'finals': finals, 'reel1': reel1, 'reel2': reel2,
                  'moves_strict': T.choose_moves(b, T.move_ctx(ctx), True, seed=sid), 'moves_loose': T.choose_moves(b, T.move_ctx(ctx), False, shown=['fins', 'bands'], seed=sid)})
json.dump(T.jsonable(cases), open('/Users/mayank/XTRA/teruconFacade/TeruconFacade_2/server/test/golden/design.json', 'w'))
print(len(cases), 'cases;', sum(len(c['reel1']) for c in cases), 'reel items')
