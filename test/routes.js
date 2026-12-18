/*global describe, it */
'use strict';
// Tests run inside the database against the live Scatter* collections (POST /_api/foxx/tests?mount=<mount>).
// Fixtures: Fagus sylvatica (530 units, 35 853 cells), WorldClim 2.1 and EU-Trees4F datasets from the catalogue.
const { expect } = require('chai');
const request = require('@arangodb/request');
const { db } = require('@arangodb');
const base = module.context.baseUrl;
const get = (path, qs) => request.get(`${base}${path}`, { qs });
const post = (path, body) => request.post(`${base}${path}`, { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
const json = (r) => JSON.parse(r.body);
const K = require('../lib/config').K;
// A public-only instance (configuration maxLevel = public, the work server) clamps every level to public: the two tests that
// need the value and manage levels are skipped there, and one test checks the clamp instead.
const PUBLIC_ONLY = module.context.configuration.maxLevel === 'gcu_loc_coordinates-restriction_public';

describe('catalogue', function () {
    const cat = json(get('/catalogue'));
    it('lists three datasets, their climates, the axes and the species', function () {
        expect(cat.datasets).to.have.lengthOf(3);
        expect(cat.climates.length).to.be.greaterThan(10);
        expect(cat.axes[K.X]).to.include('env_climate_bio01');
        expect(cat.axes.pairs).to.have.lengthOf(5);
        // the installation fact the conditional warnings read: a boolean, whatever this instance holds
        expect(cat.facts['ui_layout_fact_climate-grids']).to.be.a('boolean');
        // the indicators each climate holds: EU-Trees4F lacks four of the ten, radiation exists on the WorldClim reference period only
        const t4 = cat.climates.find((c) => c.src === 'eutrees4f' && c.present), w = cat.climates.find((c) => c.src === 'worldclim' && c.present), wf = cat.climates.find((c) => c.src === 'worldclim' && !c.present);
        expect(t4.axes).to.have.lengthOf(6); expect(t4.axes).to.not.include('env_climate_tas_coldest');
        expect(w.axes).to.have.lengthOf(10); expect(wf.axes).to.not.include('env_climate_srad_spring-summer');
        expect(cat.species.map((s) => s.species)).to.include('Fagus sylvatica');
        expect(cat.cells).to.be.greaterThan(200000);
    });
    it('names periods and scenarios as dictionary terms with data aliases', function () {
        const wc = cat.climates.find((c) => c.src === 'worldclim' && c.present);
        expect(wc[K.period]).to.equal('env_climate_period_worldclim21_1970-2000');
        expect(wc[K.scenario]).to.equal('env_climate_scenario_historical');
        expect(wc.period).to.equal('1970-2000');
    });
});

describe('base and species', function () {
    const cat = json(get('/catalogue'));
    const wc = cat.climates.find((c) => c.src === 'worldclim' && c.present), fut = cat.climates.find((c) => c.src === 'worldclim' && !c.present);
    const climate = (c) => ({ [K.dataset]: c[K.dataset], [K.period]: c[K.period], [K.scenario]: c[K.scenario] });
    it('GET /base returns one entry per cell of the global order, with an ETag honoured by If-None-Match', function () {
        const r = get('/base', climate(wc));
        expect(r.status).to.equal(200);
        const arr = json(r);
        expect(arr).to.have.lengthOf(cat.cells);
        expect(arr.find((v) => v)).to.have.lengthOf(2);
        const etag = r.headers.etag; expect(etag).to.be.a('string');
        const again = request.get(`${base}/base`, { qs: climate(wc), headers: { 'if-none-match': etag } });
        expect(again.status).to.equal(304);
    });
    it('GET /base rejects an unknown period naming the key', function () {
        const r = get('/base', { ...climate(wc), [K.period]: 'env_climate_period_worldclim21_1900-1930' });
        expect(r.status).to.equal(400);
        expect(r.body).to.include(K.period);
    });
    it('GET /species/cells is a sorted index list within the order', function () {
        const idx = json(get('/species/cells', { species: 'Fagus sylvatica' }));
        expect(idx.length).to.be.greaterThan(30000);
        expect(idx.every((v, i) => i === 0 || v > idx[i - 1])).to.equal(true);
        expect(idx[idx.length - 1]).to.be.lessThan(cat.cells);
    });
    it('GET /species/classes returns one digit per cell for an EU-Trees4F future, 404 for the reference period', function () {
        const t4 = cat.climates.filter((c) => c.src === 'eutrees4f'), f = t4.find((c) => !c.present), p = t4.find((c) => c.present);
        const r = get('/species/classes', { species: 'Quercus ilex', ...climate(f) });
        if (r.status === 404) return;   // PanesSuitability not loaded for this species on this server
        const j = json(r);
        expect(j.cells).to.have.lengthOf(cat.cells);
        expect(j.cells).to.match(/^[0-3]+$/);
        expect(get('/species/classes', { species: 'Quercus ilex', ...climate(p) }).status).to.equal(404);
    });
    it('GET /species/cells returns 404 for an unknown species', function () {
        expect(get('/species/cells', { species: 'Nullus arbor' }).status).to.equal(404);
    });
    (PUBLIC_ONLY ? it.skip : it)('GET /species/units: public omits restricted units, value returns them without a point, manage adds the point for the requester\'s country only', function () {
        const common = { species: 'Fagus sylvatica', [K.dataset]: wc[K.dataset] };
        const pub = json(get('/species/units', { ...common, [K.level]: 'gcu_loc_coordinates-restriction_public' }));
        const val = json(get('/species/units', { ...common, [K.level]: 'gcu_loc_coordinates-restriction_value' }));
        expect(pub.every((u) => !u['gcu_loc_coordinates-restriction'])).to.equal(true);
        expect(val.length).to.be.greaterThan(pub.length);
        const restricted = val.filter((u) => u['gcu_loc_coordinates-restriction']);
        expect(restricted.every((u) => !('gcu_loc_climate' in u))).to.equal(true);
        expect(restricted[0].values[wc.key]).to.have.lengthOf(2);
        expect(restricted[0].values[fut.key]).to.have.lengthOf(2);
        const country = restricted[0].gcu_id_number.slice(0, 3);
        const man = json(get('/species/units', { ...common, [K.level]: 'gcu_loc_coordinates-restriction_manage', [K.country]: 'ISO_3166_1_' + country }));
        const mine = man.filter((u) => u['gcu_loc_coordinates-restriction'] && u.gcu_id_number.startsWith(country));
        const others = man.filter((u) => u['gcu_loc_coordinates-restriction'] && !u.gcu_id_number.startsWith(country));
        expect(mine.length).to.equal(restricted.filter((u) => u.gcu_id_number.startsWith(country)).length);   // the country filter: that country's restricted units
        expect(mine.every((u) => 'gcu_loc_climate' in u)).to.equal(true);
        expect(others).to.have.lengthOf(0);
    });
    (PUBLIC_ONLY ? it : it.skip)('on a public-only instance the value and manage levels are clamped: no restricted unit, no withheld geometry', function () {
        const common = { species: 'Fagus sylvatica', [K.dataset]: wc[K.dataset] };
        const pub = json(get('/species/units', { ...common, [K.level]: 'gcu_loc_coordinates-restriction_public' }));
        const man = json(get('/species/units', { ...common, [K.level]: 'gcu_loc_coordinates-restriction_manage' }));
        expect(man.length).to.equal(pub.length);
        expect(man.every((u) => !u['gcu_loc_coordinates-restriction'] && 'gcu_loc_climate' in u)).to.equal(true);
        const index = json(get('/units/index', { [K.level]: 'gcu_loc_coordinates-restriction_manage' }));
        expect(index.some((u) => u['gcu_loc_coordinates-restriction'])).to.equal(false);
        expect(json(get('/health')).configuration.maxLevel).to.equal('gcu_loc_coordinates-restriction_public');
    });
    it('GET /species/units without a species lists every unit the level allows, the units index as many', function () {
        const all = json(get('/species/units', { [K.dataset]: wc[K.dataset] })), index = json(get('/units/index'));
        expect(all.length).to.equal(index.length);
        expect(all.length).to.be.greaterThan(3000);
        expect(Object.keys(all[0].values).length).to.be.greaterThan(0);
    });
    it('GET /species/units without a level is the public level', function () {
        const r = json(get('/species/units', { species: 'Fagus sylvatica' }));
        expect(r.every((u) => !u['gcu_loc_coordinates-restriction'])).to.equal(true);
        expect(Object.keys(r[0].values)).to.have.lengthOf(0);   // no dataset, no values
        expect(r[0].geo_shape_elevation).to.be.a('number');   // the polygon's mean elevation, with its minimum and maximum
        expect(r[0]['gcu_loc_elevation-min']).to.be.at.most(r[0]['gcu_loc_elevation-max']);
    });
});

describe('selection', function () {
    const cat = json(get('/catalogue'));
    const wc = cat.climates.find((c) => c.src === 'worldclim' && c.present);
    it('a polygon returns the cells inside, as indices', function () {
        const r = json(post('/selection', { [K.selection]: { type: 'Polygon', coordinates: [[[7.8, 47.8], [8.4, 47.8], [8.4, 48.4], [7.8, 48.4], [7.8, 47.8]]] } }));
        expect(r.cells.length).to.be.greaterThan(100);
        expect(r.cells.every((v, i) => i === 0 || v > r.cells[i - 1])).to.equal(true);
    });
    it('a polygon selects what it encloses, in either drawing direction', function () {
        const ccw = [[7.8, 47.8], [8.4, 47.8], [8.4, 48.4], [7.8, 48.4], [7.8, 47.8]], cw = ccw.slice().reverse();
        const a = json(post('/selection', { [K.selection]: { type: 'Polygon', coordinates: [ccw] } })), b = json(post('/selection', { [K.selection]: { type: 'Polygon', coordinates: [cw] } }));
        expect(b.cells).to.eql(a.cells);
        const hole = [[8.0, 48.0], [8.2, 48.0], [8.2, 48.2], [8.0, 48.2], [8.0, 48.0]];   // a hole, wound either way, is left out
        const h1 = json(post('/selection', { [K.selection]: { type: 'Polygon', coordinates: [ccw, hole] } })), h2 = json(post('/selection', { [K.selection]: { type: 'Polygon', coordinates: [cw, hole.slice().reverse()] } }));
        expect(h1.cells.length).to.be.lessThan(a.cells.length); expect(h2.cells).to.eql(h1.cells);
        const e1 = json(post('/selection/elevation', { [K.selection]: { type: 'Polygon', coordinates: [[[7.8, 47.8], [8.0, 47.8], [8.0, 48.0], [7.8, 48.0], [7.8, 47.8]]] } })), e2 = json(post('/selection/elevation', { [K.selection]: { type: 'Polygon', coordinates: [[[7.8, 47.8], [7.8, 48.0], [8.0, 48.0], [8.0, 47.8], [7.8, 47.8]]] } }));
        expect(e2.cells).to.equal(e1.cells);
    });
    it('a point returns the climate values from the 1 km grid, with or without a surveyed cell', function () {
        const r = json(post('/selection', { [K.selection]: { type: 'Point', coordinates: [8.1, 48.0] }, [K.dataset]: wc[K.dataset], [K.period]: wc[K.period], [K.scenario]: wc[K.scenario] }));
        const GRID = !!db._collection('WorldClim') && db._collection('WorldClim').count() > 0;   // a slim instance has no 1 km grids: the nearest surveyed cell answers
        expect(r.point.source).to.equal(GRID ? 'WorldClim' : 'ScatterOccurrences');
        expect(r.point.values).to.have.lengthOf(2);
        expect(r.point.values[0]).to.be.within(-5, 25);
        if (GRID) expect(r.geo_shape_elevation).to.be.within(100, 1500);   // the Black Forest, from the WorldClim elevation layer
        expect(json(post('/selection', { [K.selection]: { type: 'Point', coordinates: [8.1, 48.0] } })).geo_shape_elevation).to.equal(r.geo_shape_elevation);   // no climate needed
    });
    it('the reading: a shape gives the surveyed cells or the 1 km grid cells of the source, within the installation\'s limit', function () {
        const GRID = cat.facts['ui_layout_fact_climate-grids'], LIMIT = cat.facts['ui_layout_fact_grid-cells-limit'];
        const climate = { [K.dataset]: wc[K.dataset], [K.period]: wc[K.period], [K.scenario]: wc[K.scenario] }, CELLS = 'ui_layout_scatterplot_selection_cells';
        const serbia = { type: 'Polygon', coordinates: [[[21.0, 43.3], [21.2, 43.3], [21.2, 43.5], [21.0, 43.5], [21.0, 43.3]]] };   // no EU-Forest plot there
        const surveyed = json(post('/selection', Object.assign({ [K.selection]: serbia, [CELLS]: 'ui_layout_scatterplot_selection_surveyed' }, climate)));
        expect(surveyed.reading).to.equal('ui_layout_scatterplot_selection_surveyed'); expect(surveyed.cells).to.have.lengthOf(0);
        const r = json(post('/selection', Object.assign({ [K.selection]: serbia }, climate)));
        if (!GRID) { expect(r.reading).to.equal('ui_layout_scatterplot_selection_surveyed'); expect(LIMIT).to.equal(0); return; }   // a slim instance reads the survey for every source
        expect(r.reading).to.equal('ui_layout_scatterplot_selection_grid');
        expect(r.grid).to.have.lengthOf(24 * 24);   // 0.2° × 0.2° of 30″ cells
        expect(r.grid.filter(Boolean).length).to.equal(r.grid.length); expect(r.grid[0][0]).to.be.within(0, 20);
        const derived = json(post('/selection', Object.assign({ [K.selection]: serbia, [K.X]: 'env_climate_continentality', [K.Y]: 'env_climate_pr_winter' }, climate)));
        expect(derived.grid).to.have.lengthOf(r.grid.length); expect(derived.grid[0][0]).to.be.within(10, 35);
        const eu = cat.climates.find((c) => c.src === 'eutrees4f' && c.present);   // no 1 km grid: the survey answers whatever is asked
        expect(json(post('/selection', { [K.selection]: serbia, [K.dataset]: eu[K.dataset], [K.period]: eu[K.period], [K.scenario]: eu[K.scenario] })).reading).to.equal('ui_layout_scatterplot_selection_surveyed');
        const big = json(post('/selection', Object.assign({ [K.selection]: { type: 'Polygon', coordinates: [[[5, 43], [15, 43], [15, 50], [5, 50], [5, 43]]] } }, climate)));
        expect(big.grid).to.equal(null); expect(big.too_large.limit).to.equal(LIMIT); expect(big.too_large.cells).to.be.above(LIMIT);
    });
    it('a shape\'s elevation range comes from the 1 km elevation layer, within the limit', function () {
        const GRID = cat.facts['ui_layout_fact_climate-grids'];
        expect(cat.facts['ui_layout_fact_nearest-cell-distance']).to.be.above(0);
        const r = json(post('/selection/elevation', { [K.selection]: { type: 'Polygon', coordinates: [[[7.8, 47.8], [8.0, 47.8], [8.0, 48.0], [7.8, 48.0], [7.8, 47.8]]] } }));   // the Black Forest
        if (!GRID) { expect(r.elevation).to.equal(null); return; }
        expect(r.cells).to.equal(24 * 24);
        expect(r.elevation.geo_shape_elevation_min).to.be.below(r.elevation.geo_shape_elevation); expect(r.elevation.geo_shape_elevation).to.be.below(r.elevation.geo_shape_elevation_max);
        expect(r.elevation.geo_shape_elevation_max).to.be.within(800, 1600);
        const big = json(post('/selection/elevation', { [K.selection]: { type: 'Polygon', coordinates: [[[5, 43], [15, 43], [15, 50], [5, 50], [5, 43]]] } }));
        expect(big.elevation).to.equal(null); expect(big.too_large.cells).to.be.above(big.too_large.limit);
        expect(post('/selection/elevation', { [K.selection]: { type: 'Point', coordinates: [8, 48] } }).status).to.equal(400);
    });
    it('a line is rejected', function () {
        expect(post('/selection', { [K.selection]: { type: 'LineString', coordinates: [[0, 0], [1, 1]] } }).status).to.equal(400);
    });
});

describe('units, maps, state, health', function () {
    it('the reference point flag: the units carry how far the point\'s climate lies outside the area\'s range, the area\'s mean, minimum and maximum, and the point\'s elevation', function () {
        const wc = json(get('/catalogue')).climates.find((c) => c.src === 'worldclim' && c.present);
        const index = json(get('/units/index'));
        const withFacts = index.filter((u) => u.climate_excess && u.climate_excess[wc[K.dataset]]);
        expect(withFacts.length).to.be.above(index.length * 0.9);
        expect(withFacts.filter((u) => u.climate_excess[wc[K.dataset]][0] === 0).length, 'most points lie within their area\'s range').to.be.above(withFacts.length * 0.9);
        expect(index.filter((u) => typeof u.gcu_loc_climate_elevation === 'number').length).to.be.above(index.length * 0.9);
        const units = json(get('/species/units', { species: 'Fagus sylvatica', [K.dataset]: wc[K.dataset] }));
        const u = units.find((x) => Object.keys(x.gcu_loc_climate_area).length), k = Object.keys(u.values)[0];
        for (const i of [0, 1]) { expect(u.gcu_loc_climate_area_min[k][i]).to.be.at.most(u.gcu_loc_climate_area[k][i] + 1e-6); expect(u.gcu_loc_climate_area_max[k][i]).to.be.at.least(u.gcu_loc_climate_area[k][i] - 1e-6); }
    });
    it('GET /units/index at the public level has no restricted unit and country terms', function () {
        const r = json(get('/units/index'));
        expect(r.length).to.be.greaterThan(3000);
        expect(r.every((u) => !u['gcu_loc_coordinates-restriction'])).to.equal(true);
        expect(r[0].gcu_id_country).to.match(/^ISO_3166_1_[A-Z]{3}$/);
        expect(r[0]).to.have.property('geo_shape_elevation');
    });
    (PUBLIC_ONLY ? it.skip : it)('GET /units/geo gives points for a species and withholds a restricted unit below manage', function () {
        const fc = json(get('/units/geo', { species: 'Fagus sylvatica' }));
        expect(fc.type).to.equal('FeatureCollection');
        expect(fc.features.length).to.be.greaterThan(400);
        const restricted = json(get('/units/index', { [K.level]: 'gcu_loc_coordinates-restriction_value' })).find((u) => u['gcu_loc_coordinates-restriction']);
        const one = json(get('/units/geo', { [K.unit]: restricted.gcu_id_number, [K.level]: 'gcu_loc_coordinates-restriction_value' }));
        expect(one.withheld).to.equal(true);
        expect(one.features).to.have.lengthOf(0);
    });
    it('GET /maps lists the Atlas and EU-Trees4F layers of beech', function () {
        const m = json(get('/maps', { species: 'Fagus sylvatica' }));
        expect(m.atlas_rpp.path).to.be.a('string');
        expect(Object.keys(m.eutrees4f).length).to.be.greaterThan(10);
    });
    it('POST /state/validate forwards to the dictionary and fills the defaults', function () {
        const r = post('/state/validate', { species: 'Fagus sylvatica' });
        expect(r.status).to.equal(200);
        const v = json(r);
        expect(v.ok).to.equal(true);
        expect(v.document.ui_layout_mode).to.equal('ui_layout_mode_auto');
    });
    it('GET /health reports the collections and the dictionary', function () {
        const h = json(get('/health'));
        expect(h.collections.ScatterOccurrences.count).to.be.greaterThan(200000);
        expect(h.collections.PanesCache).to.not.equal(null);
        expect(h.dictionary.ok).to.equal(true);
    });
});
