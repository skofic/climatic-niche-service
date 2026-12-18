'use strict';
const createRouter = require('@arangodb/foxx/router');
const joi = require('joi');
const { resolveClimate, resolveAxes } = require('../lib/state');
const { selection, shapeElevation } = require('../lib/queries');
const { guard } = require('../lib/http');
const { K } = require('../lib/config');
const router = createRouter();

// A selection is what its outline ENCLOSES (Milko, 2026-12-18). ArangoDB reads GeoJSON as S2 does: a ring wound clockwise
// encloses everything outside it, so a polygon drawn by hand in that direction would select the rest of the world. These
// routes take shapes drawn on the map, so they turn each ring to the standard winding (outer ring counter-clockwise,
// holes clockwise) before reading. The turn is a property of THESE routes only: a polygon that comes from a source (the
// units, the chorology) is stored as its source wound it and is never passed through here. The test is the signed area
// on the plane of longitude and latitude, right for any shape smaller than a hemisphere that does not cross the
// antimeridian, which the project region guarantees.
const area2 = (r) => r.reduce((a, c, i) => a + (i ? (c[0] - r[i - 1][0]) * (c[1] + r[i - 1][1]) : 0), 0);   // > 0: clockwise
const turnRings = (rings) => rings.map((r, i) => ((area2(r) > 0) === (i === 0) ? r.slice().reverse() : r));
const enclosed = (g) => g.type === 'Polygon' ? Object.assign({}, g, { coordinates: turnRings(g.coordinates) })
    : g.type === 'MultiPolygon' ? Object.assign({}, g, { coordinates: g.coordinates.map(turnRings) }) : g;
router.tag('Selection');

// POST /selection  body: { ui_layout_map_selection: <GeoJSON>, ui_layout_scatterplot_selection_cells?, std_dataset_ids?, env_climate_period?, env_climate_scenario?, ui_layout_scatterplot_X?, ui_layout_scatterplot_Y? }
router.post('/', guard(function (req, res) {
    const b = req.body, g = b[K.selection];
    if (!g || !g.type) res.throw(400, `${K.selection}: a GeoJSON geometry is required`);
    const c = resolveClimate(b, { required: false }), axes = c ? resolveAxes(b) : null;
    res.json(selection(enclosed(g), c, axes, b[K.cells]));
}))
.body(joi.object({
    [K.selection]: joi.object({ type: joi.string().valid('Point', 'Polygon', 'MultiPolygon').required(), coordinates: joi.array().required() }).required(),
    [K.dataset]: joi.alternatives().try(joi.string(), joi.array().items(joi.string())).optional(),
    [K.period]: joi.string().optional(), [K.scenario]: joi.string().optional(), [K.X]: joi.string().optional(), [K.Y]: joi.string().optional(),
}).unknown(true), 'A partial pane state: the drawn geometry (WGS84) and, for a point, the climate whose values to read')
.response(['application/json'], '{ cells: index list of the surveyed cells inside; for a point also nearest { cell, metres }, geo_shape_elevation (m, from the WorldClim 2.1 elevation layer of the containing 1 km cell, null outside the grid) and point { cell, source, found, values: [x, y] } }')
.error(400, 'No geometry, or an unknown climate / axis')
.summary('A map geometry → cells; a point → climate values')
.description(
    'The map → scatterplot link. The selection is what the outline encloses: a ring is read in either drawing direction (the route turns it to the standard winding, as the shapes are drawn by hand). A **Polygon** (or MultiPolygon) returns the positions, in the global cell order, of the survey cells it contains (geo index). ' +
    'What is read is the state\'s `ui_layout_scatterplot_selection_cells`: the surveyed cells or the 1 km grid cells of the climate source (the default where the source has a grid, installed here, and the state names a climate and axes); `reading` says which one answered. With the grid reading a shape returns `grid`, the pair of every 1 km cell whose centre lies inside it (in a fixed order, null where a value is absent), or `too_large: { cells, limit }` when it holds more cells than the `maxGridCells` setting. ' +
    'A **Point** returns the containing survey cell if one lies within 710 m (the half-diagonal of a 1 km cell), the nearest one within 5 km with its distance, and — when the state names a climate and axes — ' +
    'the pair at that place: from the 1 km grid (WorldClim / Chelsa collections, the containing cell found by its derived key, the indicators derived as the loaders derive them) or, for EU-Trees4F, from the nearest survey cell within 5 km (its layers are 10 km cells; `nearest.metres` says how far).');

// POST /selection/elevation  body: { ui_layout_map_selection: <GeoJSON Polygon | MultiPolygon> }
router.post('/elevation', guard(function (req, res) {
    const g = req.body[K.selection];
    if (!g || (g.type !== 'Polygon' && g.type !== 'MultiPolygon')) res.throw(400, `${K.selection}: a Polygon or MultiPolygon is required`);
    res.json(shapeElevation(enclosed(g)));
}))
.body(joi.object({ [K.selection]: joi.object({ type: joi.string().valid('Polygon', 'MultiPolygon').required(), coordinates: joi.array().required() }).required() }).unknown(true), 'The drawn shape (WGS84)')
.response(['application/json'], '{ cells: the 1 km cells whose centre lies inside the shape; elevation: { geo_shape_elevation_min, geo_shape_elevation, geo_shape_elevation_max (m), cells: those with a value } or null; too_large: { cells, limit } when the shape holds more cells than maxGridCells }')
.error(400, 'No shape')
.summary('A drawn shape → its elevation range')
.description('Minimum, mean and maximum of the WorldClim 2.1 elevation layer over the 1 km cells whose centre lies inside the shape, for the map\'s read-out. The shape is held to the `maxGridCells` limit and refused before anything is read; `elevation` is null where the 1 km grid is not installed or the shape lies over the sea.');

module.exports = router;
