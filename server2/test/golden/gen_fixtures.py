import sys, os
sys.modules['modal'] = None
sys.path.insert(0, '/Users/mayank/XTRA/teruconFacade/TeruconFacade_2/backend')
import terucon_backend as T
import numpy as np
D = '/Users/mayank/XTRA/teruconFacade/TeruconFacade_2/server/test/fixtures/'
def w(name, b): open(D + name, 'wb').write(b); print(name, len(b))
w('facade4_14m.jpg', T.to_jpeg(T.synthetic_facade(4, 14.0), 90))
w('facade3_10m.jpg', T.to_jpeg(T.synthetic_facade(3, 10.0), 90))
w('facade5_16m_seed3.jpg', T.to_jpeg(T.synthetic_facade(5, 16.0, seed=3), 90))
w('swatch_grey.jpg', T.to_jpeg(np.full((64, 64, 3), 200, np.uint8)))
m = np.zeros((600, 800), np.uint8); m[100:500, 100:700] = 255
w('mask_800x600.png', T.to_png(m))
