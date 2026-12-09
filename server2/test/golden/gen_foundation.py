import sys, json, os, math
sys.modules['modal'] = None
sys.path.insert(0, '/Users/mayank/XTRA/teruconFacade/TeruconFacade_2/backend')
os.environ['SIGNING_KEY'] = 'golden-signing-key-0123456789'
import terucon_backend as T
import numpy as np

out = {}
sids = ['0123456789abcdef0123456789abcdef', 'ffffffffffffffffffffffffffffffff', 'a' * 32]
out['session_tokens'] = {s: T.session_token(s) for s in sids}
out['media_sigs'] = [{'key': k, 'exp': e, 'sig': T._sig(f'media:{k}:{e}', 24)} for k, e in
                     [('s/abc/final/modern-1234.jpg', 1900000000), ('catalogue/swatch/TIPL-SB826-1795935863.jpg', 1800000000)]]
out['hex_to_rgb'] = {h: list(T.hex_to_rgb(h)) for h in ['#D7D1C7', '#fff', 'abc123', '#12', '', 'zzzzzz', '#ff00ff80', '##123456']}
cols = [(215, 209, 199), (0, 0, 0), (255, 255, 255), (62, 60, 61), (181, 101, 61), (82, 90, 95), (10, 200, 30), (128, 128, 128)]
out['lab'] = [{'rgb': list(c), 'lab': [float(x) for x in T.rgb_to_lab(np.array(c))]} for c in cols]
pairs = []
for i, a in enumerate(cols):
    for b in cols[i:]:
        pairs.append({'a': [float(x) for x in T.rgb_to_lab(np.array(a))], 'b': [float(x) for x in T.rgb_to_lab(np.array(b))]})
for p in pairs:
    p['de'] = T.delta_e2000(p['a'], p['b'])
out['de2000'] = pairs
# CIEDE2000 reference vectors (Sharma et al.), a few
ref = [((50.0, 2.6772, -79.7751), (50.0, 0.0, -82.7485)), ((50.0, 3.1571, -77.2803), (50.0, 0.0, -82.7485)),
       ((50.0, 2.5, 0.0), (50.0, 0.0, -2.5)), ((60.2574, -34.0099, 36.2677), (60.4626, -34.1751, 39.4387)),
       ((2.0776, 0.0795, -1.1350), (0.9033, -0.0636, -0.5514))]
out['de_ref'] = [{'a': list(a), 'b': list(b), 'de': T.delta_e2000(a, b)} for a, b in ref]
rounds = [0.5, 1.5, 2.5, 3.5, -0.5, -1.5, -2.5, 0.49999, 7.0, 12345.5, 2.675, 0.125, 1.005, 179.35, 2.5e6 + 0.5]
out['round0'] = [{'x': x, 'r': round(x)} for x in rounds]
out['round2'] = [{'x': x, 'r': round(x, 2)} for x in [2.675, 0.125, 1.005, 179.355, 0.375, 14.235, -0.125, 99.995, 3.14159, 5.0]]
out['round1'] = [{'x': x, 'r': round(x, 1)} for x in [0.25, 0.35, 14.25, 2.45, 1.15, 0.05, -0.25]]
objs = [{'b': 1, 'a': [1, 2, {'z': 'é', 'y': None}], 'c': 'tab\t"q"\\'}, {'floors': 4, 'w': 14.5, 'name': 'Café ☕', 'big': 1e21, 'small': 1e-7},
        [], {}, {'k': True, 'n': False}, {'nested': {'b': [1.5, 2.25], 'a': 'x'}}, {'emoji': '😀', 'pi': 3.14159265358979}]
out['dumps'] = [{'obj': o, 'dumps': json.dumps(o, sort_keys=True, default=str), 'hash': T.stable_hash(o)} for o in objs]
cj = {'a': {'$bad': 1, 'ok.dot': 2, 'fine': 'x' * 2500, 'lst': list(range(300))}, 'k' * 80: 1, 'deep': {'1': {'2': {'3': {'4': {'5': {'6': {'7': {'8': {'9': {'10': 'x'}}}}}}}}}}}
out['clean_client_json'] = {'in': cj, 'out': T.clean_client_json(cj)}
out['catalogue'] = T.default_catalogue()
cat = T.default_catalogue()
out['public_catalogue_keys'] = {'systems': [(s['key'], len(s['products'])) for s in cat['systems']]}
json.dump(out, open('/Users/mayank/XTRA/teruconFacade/TeruconFacade_2/server/test/golden/foundation.json', 'w'), indent=1, default=str)
print('ok', len(json.dumps(out)))
