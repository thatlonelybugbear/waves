import { resolveIsHidden, resolveIsProne } from './waves-optional-resolution.mjs';

const MODULE_ID = 'waves';
let performanceDebug = false;
let performanceFlush;
const performanceStats = new Map();

export function setPerformanceDebug(enabled) {
	performanceDebug = enabled;
	if (!enabled) performanceStats.clear();
}

function profile(name, callback) {
	if (!performanceDebug) return callback();
	const start = performance.now();
	try {
		return callback();
	} finally {
		const duration = performance.now() - start;
		const stats = performanceStats.get(name) ?? { calls: 0, total: 0, max: 0 };
		stats.calls++;
		stats.total += duration;
		stats.max = Math.max(stats.max, duration);
		performanceStats.set(name, stats);
		performanceFlush ??= setTimeout(() => {
			console.groupCollapsed('WAVES performance');
			console.table(
				Object.fromEntries(
					Array.from(performanceStats, ([key, value]) => [
						key,
						{
							calls: value.calls,
							totalMs: Number(value.total.toFixed(2)),
							averageMs: Number((value.total / value.calls).toFixed(3)),
							maxMs: Number(value.max.toFixed(3)),
						},
					]),
				),
			);
			console.groupEnd();
			performanceStats.clear();
			performanceFlush = undefined;
		}, 1000);
	}
}
function getWallElevationRanges(wall) {
	if (wall?.documentName !== 'Wall') return [{ bottom: -Infinity, top: Infinity }];
	const height = wall.getFlag(MODULE_ID, 'height') ?? wall._source?.flags?.rat?.height ?? {};
	const bottom = height.bottom === '' || height.bottom == null ? -Infinity : Number(height.bottom);
	const top = height.top === '' || height.top == null ? Infinity : Number(height.top);
	if (bottom !== -Infinity || top !== Infinity) return [{ bottom, top }];
	if (!wall.levels.size) return [{ bottom: -Infinity, top: Infinity }];
	return Array.from(wall.parent?.levels ?? [])
		.filter((level) => wall.includedInLevel(level))
		.map((level) => level.elevation);
}

function wallBlocksAtElevation(wall, elevation) {
	return getWallElevationRanges(wall).some(({ bottom, top }) => bottom <= elevation && elevation < top);
}

function wallOverlapsElevationRange(wall, bottom, top) {
	return getWallElevationRanges(wall).some((range) => range.bottom < top && range.top > bottom);
}

function hasBlockingWallVolumeCollision(origin, destination, bottom, top) {
	if (!canvas.dimensions.rect.contains(origin.x, origin.y)) return false;
	for (const level of canvas.scene.levels) {
		const collisions = CONFIG.Canvas.polygonBackends.move.testCollision(origin, destination, { type: 'move', mode: 'all', level });
		if (collisions.some((collision) => Array.from(collision.edges).some((edge) => wallOverlapsElevationRange(edge.object, bottom, top)))) return true;
	}
	return false;
}

function isPointOnSightWall(point) {
	return Array.from(canvas.scene.walls).some((document) => {
		if (document.sight === CONST.EDGE_SENSE_TYPES.NONE) return false;
		if (document.door && document.ds === CONST.WALL_DOOR_STATES.OPEN) return false;
		if (!wallBlocksAtElevation(document, point.elevation)) return false;
		const [x1, y1, x2, y2] = document.c;
		const a = { x: x1, y: y1 }, b = { x: x2, y: y2 };
		if (x1 === x2 && y1 === y2) {
			return Math.hypot(point.x - x1, point.y - y1) <= 1;
		}
		const closest = foundry.utils.closestPointToSegment(point, a, b);
		return Math.hypot(point.x - closest.x, point.y - closest.y) <= 1;
	});
}

function getSourceSampleAnchor(document, origin, xyPoints, elevation) {
	const center = { x: origin.x, y: origin.y, elevation };
	if (!isPointOnSightWall(center)) return center;
	const previous = sourceAnchorHistory.get(document.uuid);
	const reference = previous && !(previous.x.almostEqual(origin.x) && previous.y.almostEqual(origin.y)) ? previous : Array.from(xyPoints.values()).find((point) => !(point.x.almostEqual(origin.x) && point.y.almostEqual(origin.y)));
	if (!reference) return center;
	const distance = Math.hypot(reference.x - origin.x, reference.y - origin.y);
	if (!distance) return center;
	return { x: origin.x + (reference.x - origin.x) / distance, y: origin.y + (reference.y - origin.y) / distance, elevation };
}
function getWallCollisionOptions(source) {
	const document = source?.document ?? source;
	if (document?.documentName === 'Token' && document.getSize) {
		const { width, height } = document.getSize();
		return { externalRadius: Math.min(width, height) / 2 };
	}
	const object = source?.document ? source : source?.object;
	return { externalRadius: object?.externalRadius ?? source?.data?.externalRadius ?? 0 };
}

export function hasBlockingWallCollision(origin, destination, type = 'move', { useThreshold = type === 'sight' || type === 'light' || type === 'darkness', externalRadius = 0, priority = 0 } = {}) {
	if (!canvas.dimensions.rect.contains(origin.x, origin.y)) return false;
	const backend = CONFIG.Canvas.polygonBackends[type];
	const thresholdOrigin = { x: Math.round(origin.x), y: Math.round(origin.y) };
	for (const level of canvas.scene.levels) {
		// Retain threshold intersections so attenuation can limit rays beyond the wall.
		const collisions = backend.testCollision(origin, destination, { type, mode: 'all', level, useThreshold: false, externalRadius, priority, wavesIntersectionElevation: true });
		if (
			collisions.some((collision) => {
				const elevation = origin.elevation + (destination.elevation - origin.elevation) * collision._distance;
				return Array.from(collision.edges).some((edge) => {
					if (!wallBlocksAtElevation(edge.object, elevation)) return false;
					if (!useThreshold || (edge.a.x === edge.b.x && edge.a.y === edge.b.y) || !edge.applyThreshold(type, thresholdOrigin, externalRadius)) return true;
					if (!edge.threshold?.attenuation) return false;
					// Match Foundry's radial threshold attenuation (PointSourcePolygon).
					const closest = foundry.utils.closestPointToSegment(thresholdOrigin, edge.a, edge.b);
					const inside = Math.hypot(closest.x - thresholdOrigin.x, closest.y - thresholdOrigin.y);
					const proximity = edge[type] === CONST.EDGE_SENSE_TYPES.PROXIMITY;
					const distance = proximity ? Math.max(inside - externalRadius, 0) : inside + externalRadius;
					const ratio = distance / edge.threshold[type];
					const inverse = proximity ? 1 - ratio : Math.min(1, ratio - 1);
					const outside = inverse / (2 * (1 - inverse)) * CONFIG.Wall.thresholdAttenuationMultiplier * edge.threshold[type];
					return Math.hypot(Math.round(destination.x) - thresholdOrigin.x, Math.round(destination.y) - thresholdOrigin.y) > inside + outside;
				});
			})
		)
			return true;
	}
	return false;
}

function getLevelTransition(origin, destination, originLevel, destinationLevel) {
	if (originLevel === destinationLevel) return 1;
	const delta = destination.elevation - origin.elevation;
	let [to0, to1] = delta ? [(originLevel.elevation.bottom - origin.elevation) / delta, (originLevel.elevation.top - origin.elevation) / delta] : originLevel.elevation.bottom <= origin.elevation && originLevel.elevation.top >= origin.elevation ? [-Infinity, Infinity] : [Infinity, -Infinity];
	let [td0, td1] = delta ? [(destinationLevel.elevation.bottom - origin.elevation) / delta, (destinationLevel.elevation.top - origin.elevation) / delta] : destinationLevel.elevation.bottom <= origin.elevation && destinationLevel.elevation.top >= origin.elevation ? [-Infinity, Infinity] : [Infinity, -Infinity];
	if (to0 > to1) [to0, to1] = [to1, to0];
	if (td0 > td1) [td0, td1] = [td1, td0];
	if (td0 > 1 || td1 < 0) return 1;
	if (to0 > 1 || to1 < 0) return 0;
	to1 = Math.min(to1, 1);
	td1 = Math.min(td1, 1);
	if (to1 > td1) return 1;
	to0 = Math.max(to0, 0);
	td0 = Math.max(td0, 0);
	return to0 > td0 ? 0 : Math.max(to1, td0);
}

function hasBlockingSurfaceCollision(origin, destination, type) {
	const originLevel = canvas.scene.levels.get(origin.level) ?? canvas.level;
	const destinationLevel = canvas.scene.levels.get(destination.level) ?? originLevel;
	const t = getLevelTransition(origin, destination, originLevel, destinationLevel);
	const epsilon = 1e-8;
	return canvas.scene.testSurfaceCollision(origin, destination, { type, mode: 'any', tMax: Math.min(1, t + epsilon), level: originLevel }) || (t < 1 && canvas.scene.testSurfaceCollision(origin, destination, { type, mode: 'any', tMin: Math.max(0, t - epsilon), level: destinationLevel }));
}

const tileLightMeshes = new Map();

function clearTileLightMeshes() {
	for (const entry of tileLightMeshes.values()) {
		if (entry.mesh) canvas.primary?.quadtree?.remove(entry.mesh);
		entry.container?.destroy({ children: true });
	}
	tileLightMeshes.clear();
}

function getTileLightMesh(document) {
	let entry = tileLightMeshes.get(document);
	if (entry) return entry.mesh;
	entry = {};
	tileLightMeshes.set(document, entry);
	const initialize = (texture) => {
		if (tileLightMeshes.get(document) !== entry || !texture?.valid) return;
		const mesh = new foundry.canvas.primary.PrimarySpriteMesh({ texture });
		entry.container = new foundry.canvas.primary.PrimaryCanvasContainer();
		entry.container.addChild(mesh);
		const { x, y, width, height, anchorX, anchorY, rotation } = document.shape;
		mesh.position.set(x, y);
		mesh.angle = rotation;
		mesh.resize(width, height, document.texture);
		mesh.anchor.set(anchorX, anchorY);
		mesh.textureAlphaThreshold = document.texture.alphaThreshold;
		mesh.updateCanvasTransform();
		entry.mesh = mesh;
	};
	const texture = foundry.canvas.getTexture(document.texture.src);
	if (texture?.valid) initialize(texture);
	else if (document.texture.src) {
		void foundry.canvas.loadTexture(document.texture.src).then((loaded) => {
			initialize(loaded);
			if (tileLightMeshes.get(document) !== entry) return;
			heightIlluminationCache.clear();
			if (canvas.ready) canvas.perception.update({ refreshVision: true });
		}).catch((error) => console.warn('WAVES | Unable to load light-blocking Tile texture', error));
	}
	return entry.mesh;
}

function hasBlockingTileLightCollision(origin, destination) {
	const delta = destination.elevation - origin.elevation;
	if (!delta) return false;
	for (const document of canvas.scene.tiles) {
		if (document.hidden || !document.restrictions.light) continue;
		if (!document.includedInLevel(origin.level) && !document.includedInLevel(destination.level)) continue;
		const t = (document.elevation - origin.elevation) / delta;
		if (t <= 0 || t >= 1) continue;
		const point = {
			x: Math.mix(origin.x, destination.x, t),
			y: Math.mix(origin.y, destination.y, t),
		};
		const mesh = getTileLightMesh(document);
		if (mesh ? mesh.containsCanvasPoint(point) : document.shape.testPoint(point)) return true;
	}
	return false;
}

function getTokenBounds(subject) {
	const document = subject?.document ?? subject;
	if (document?.getSize) {
		const { width, height } = document.getSize();
		const { x, y } = document;
		return { x, y, width, height, left: x, right: x + width, top: y, bottom: y + height };
	}
	return (subject?.document ? subject : document?.object)?.bounds;
}

function hasBlockingTokenCollision(origin, destination, source, target) {
	const sourceId = (source?.document ?? source)?.id;
	const targetId = (target?.document ?? target)?.id;
	const dx = destination.x - origin.x;
	const dy = destination.y - origin.y;
	const dz = destination.elevation - origin.elevation;
	return Array.from(canvas.scene.tokens).some((document) => {
		if (document.id === sourceId || document.id === targetId || document.hidden) return false;
		const bounds = getTokenBounds(document);
		const bottom = Number(document.elevation ?? 0);
		const depth = Number(document.depth);
		const top = bottom + (Number.isFinite(depth) && depth > 0 ? depth : 1) * canvas.grid.distance * (resolveIsProne(document) ? 0.5 : 1);
		let tMin = 0;
		let tMax = 1;
		for (const [start, delta, min, max] of [[origin.x, dx, bounds.left, bounds.right], [origin.y, dy, bounds.top, bounds.bottom], [origin.elevation, dz, bottom, top]]) {
			if (!delta) {
				if (start <= min || start >= max) return false;
				continue;
			}
			const a = (min - start) / delta;
			const b = (max - start) / delta;
			tMin = Math.max(tMin, Math.min(a, b));
			tMax = Math.min(tMax, Math.max(a, b));
			if (tMin >= tMax) return false;
		}
		return tMax > 0 && tMin < 1;
	});
}
let wallHeightOverlay;
let wallHeightOverlayRefreshPending = false;

function clearWallHeightOverlay() {
	if (wallHeightOverlay && !wallHeightOverlay.destroyed) wallHeightOverlay.destroy({ children: true });
	wallHeightOverlay = null;
}

function drawDashedWall(graphics, coordinates, color) {
	const [x1, y1, x2, y2] = coordinates;
	const length = Math.hypot(x2 - x1, y2 - y1);
	if (!length) return;
	const dash = 10;
	const gap = 6;
	graphics.lineStyle(3, color, 0.85);
	for (let distance = 0; distance < length; distance += dash + gap) {
		const start = distance / length;
		const end = Math.min(distance + dash, length) / length;
		graphics.moveTo(Math.mix(x1, x2, start), Math.mix(y1, y2, start));
		graphics.lineTo(Math.mix(x1, x2, end), Math.mix(y1, y2, end));
	}
}

export function refreshWallHeightOverlay() {
	clearWallHeightOverlay();
	if (isTokenMovementInProgress()) return;
	if (!canvas.ready || !game.settings?.get(MODULE_ID, 'showPassableWallOverlay')) return;
	const token = canvas.tokens.controlled[0];
	if (!token) return;
	const bottom = Number(token.document.elevation ?? 0);
	const top = bottom + Math.max(Number(token.document.depth ?? 1), 1) * canvas.grid.distance;
	const graphics = canvas.controls?.addChild(new PIXI.Graphics());
	if (!graphics) return;
	graphics.eventMode = 'none';
	for (const wall of canvas.walls.placeables) {
		if (wall.document.move === CONST.WALL_MOVEMENT_TYPES.NONE) continue;
		if (!game.user.isGM && wall.document.door === CONST.WALL_DOOR_TYPES.SECRET) continue;
		if (wallOverlapsElevationRange(wall.document, bottom, top)) continue;
		const [x1, y1, x2, y2] = wall.document.c;
		if (hasBlockingWallVolumeCollision(token.center, { x: (x1 + x2) / 2, y: (y1 + y2) / 2 }, bottom, top)) continue;
		drawDashedWall(graphics, wall.document.c, 0x00ff88);
	}
	wallHeightOverlay = graphics;
}

function getVisibilityPoint(subject) {
	const document = subject?.document ?? subject;
	if (document?.documentName === 'Token' && document.parent && document.parent !== canvas.scene) {
		throw new Error('WAVES visibility calculations require tokens from the currently viewed Scene.');
	}
	if (document?.documentName === 'Token') return { ...document.getVisionOrigin(), level: document.level };
	const point = {
		x: Number(subject?.x),
		y: Number(subject?.y),
		elevation: Number(subject?.elevation ?? 0),
		level: subject?.level ?? canvas.level?.id,
	};
	if (!Number.isFinite(point.x) || !Number.isFinite(point.y) || !Number.isFinite(point.elevation)) {
		throw new TypeError('Visibility endpoints must be points, Tokens, or TokenDocuments.');
	}
	return point;
}

function getTokenEyeProfile(subject) {
	const document = subject?.document ?? subject;
	const bottom = Number(document.elevation ?? 0);
	const depth = Number(document.depth);
	const height = (Number.isFinite(depth) && depth > 0 ? depth : 1) * canvas.grid.distance;
	const flags = document.flags?.[MODULE_ID] ?? document._source?.flags?.rat ?? {};
	const prone = resolveIsProne(subject);
	const effectiveHeight = height * (prone ? 0.5 : 1);
	const eyeHeightPercent = Number(prone ? 35 : flags.eyeHeightPercent ?? game.settings?.get(MODULE_ID, 'eyeHeightPercent') ?? 85);
	const eyeTolerancePercent = Number(prone ? 15 : flags.eyeTolerancePercent ?? game.settings?.get(MODULE_ID, 'eyeTolerancePercent') ?? 10);
	const sampleCount = Math.max(1, Math.floor(Number(prone ? 3 : flags.eyeSampleCount ?? game.settings?.get(MODULE_ID, 'eyeSampleCount') ?? 3)));
	const center = Math.clamp(bottom + (effectiveHeight * eyeHeightPercent) / 100, bottom, bottom + effectiveHeight);
	const tolerance = (effectiveHeight * Math.max(0, eyeTolerancePercent)) / 100;
	const min = Math.max(bottom, center - tolerance);
	const max = Math.min(bottom + effectiveHeight, center + tolerance);
	const elevations = sampleCount === 1 || min === max ? [center] : Array.from({ length: sampleCount }, (_, index) => min + ((max - min) * index) / (sampleCount - 1));
	return { prone, bottom, height: effectiveHeight, center, elevations };
}

export function getVisionOrigins(subject, { includePeeking } = {}) {
	includePeeking = includePeeking !== false && canSourcePeek(subject);
	const document = subject?.document ?? subject;
	const origin = getVisibilityPoint(subject);
	if (document?.documentName !== 'Token') {
		return [{ ...origin, direction: 'center', sampled: false, peek: false }];
	}

	const sourceMode = game.settings?.get(MODULE_ID, 'visionSourceMode') ?? 'singular';
	const eye = getTokenEyeProfile(subject);
	const xyPoints = new Map([[origin.x + ',' + origin.y, { x: origin.x, y: origin.y }]]);
	if (sourceMode === 'grid') {
		for (const point of getTokenVisibilityPoints(subject, 'grid')) {
			xyPoints.set(point.x + ',' + point.y, { x: point.x, y: point.y });
		}
	}

	const origins = [];
	const anchors = new Map(eye.elevations.map((elevation) => [elevation, getSourceSampleAnchor(document, origin, xyPoints, elevation)]));
	for (const point of xyPoints.values()) {
		for (const elevation of eye.elevations) {
			const anchor = anchors.get(elevation);
			if ((point.x !== origin.x || point.y !== origin.y) && getCachedCollision(anchor, { ...point, elevation }, 'sight')) continue;
			const centered = point.x === origin.x && point.y === origin.y && elevation === eye.center;
			origins.push({
				...point,
				elevation,
				level: document.level,
				direction: centered ? 'center' : 'sample',
				sampled: !centered,
				peek: false,
			});
		}
	}
	if (!includePeeking) return origins;

	const bounds = getTokenBounds(subject);
	if (!bounds) return origins;
	const clearance = Math.max(1, Math.min(bounds.width, bounds.height) * 0.05);
	const offsets = {
		north: [0, -(bounds.height / 2 + clearance)],
		northeast: [bounds.width / 2 + clearance, -(bounds.height / 2 + clearance)],
		east: [bounds.width / 2 + clearance, 0],
		southeast: [bounds.width / 2 + clearance, bounds.height / 2 + clearance],
		south: [0, bounds.height / 2 + clearance],
		southwest: [-(bounds.width / 2 + clearance), bounds.height / 2 + clearance],
		west: [-(bounds.width / 2 + clearance), 0],
		northwest: [-(bounds.width / 2 + clearance), -(bounds.height / 2 + clearance)],
	};
	const blockedDirections = new Set();
	for (const elevation of eye.elevations) {
		const base = { x: origin.x, y: origin.y, elevation };
		let adjacentToCover = false;
		for (const [direction, [dx, dy]] of Object.entries(offsets)) {
			if (!hasBlockingWallCollision(base, { x: origin.x + dx, y: origin.y + dy, elevation }, 'sight')) continue;
			blockedDirections.add(direction);
			adjacentToCover = true;
		}
		if (!adjacentToCover) continue;
		for (const [horizontalDirection, [dx, dy]] of Object.entries(offsets)) {
			const candidate = {
				x: origin.x + dx,
				y: origin.y + dy,
				elevation,
				level: document.level,
				direction: horizontalDirection,
				sampled: false,
				peek: true,
			};
			if (!canvas.dimensions.rect.contains(candidate.x, candidate.y)) continue;
			if (hasBlockingWallCollision(base, candidate, 'sight')) continue;
			origins.push(candidate);
		}
	}
	for (const direction of blockedDirections) {
		const [dx, dy] = offsets[direction];
		for (const [verticalDirection, elevation] of [['above', eye.bottom + eye.height], ['below', eye.bottom]]) {
			const base = { x: origin.x, y: origin.y, elevation };
			const candidate = { x: origin.x + dx, y: origin.y + dy, elevation, level: document.level, direction: `${direction}-${verticalDirection}`, sampled: false, peek: true };
			if (!canvas.dimensions.rect.contains(candidate.x, candidate.y)) continue;
			if (hasBlockingWallCollision(base, candidate, 'sight')) continue;
			origins.push(candidate);
		}
	}
	return origins;
}
function getTokenVisibilityPoints(subject, sampleMode) {
	const document = subject?.document ?? subject;
	if (document?.documentName !== 'Token') return [getVisibilityPoint(subject)];

	if (!canvas.grid.isGridless) {
		const points = new Map();
		const shape = canvas.grid.getShape();
		const gridSampling = (sampleMode ?? game.settings?.get(MODULE_ID, 'visibilitySampleMode') ?? 'grid') === 'grid';
		const scale = gridSampling ? 1 : 0.5;
		const boundaryInset = gridSampling ? Math.max(1, canvas.grid.size * 0.01) : 0;
		const depth = Number(document.depth);
		const bottom = Number(document.elevation ?? 0);
		const height = (Number.isFinite(depth) && depth > 0 ? depth : 1) * canvas.grid.distance * (resolveIsProne(subject) ? 0.5 : 1);
		const elevationFractions = [0.05, 0.5, 0.95];
		for (const offset of document.getOccupiedGridSpaceOffsets({ level: null })) {
			const center = canvas.grid.getCenterPoint(offset);
			for (const fraction of elevationFractions) {
				const point = { ...center, elevation: bottom + height * fraction, level: document.level };
				points.set(`${point.x},${point.y},${point.elevation}`, point);
			}
			const boundary = shape.flatMap((vertex, index) => {
				const next = shape[(index + 1) % shape.length];
				return [vertex, { x: (vertex.x + next.x) / 2, y: (vertex.y + next.y) / 2 }];
			});
			for (const vertex of boundary) {
				const radius = Math.hypot(vertex.x, vertex.y);
				const insetScale = radius ? Math.max(0, (radius - boundaryInset) / radius) : 1;
				for (const fraction of elevationFractions) {
					const point = {
						x: center.x + vertex.x * scale * insetScale,
						y: center.y + vertex.y * scale * insetScale,
						elevation: bottom + height * fraction,
						level: document.level,
					};
					points.set(`${point.x},${point.y},${point.elevation}`, point);
				}
			}
		}
		return Array.from(points.values());
	}

	const bounds = getTokenBounds(subject);
	if (!bounds) return [{ ...document.getVisionOrigin(), level: document.level }];
	const bottom = Number(document.elevation ?? 0);
	const depth = Number(document.depth);
	const height = (Number.isFinite(depth) && depth > 0 ? depth : 1) * canvas.grid.distance * (resolveIsProne(subject) ? 0.5 : 1);
	const horizontalFractions = [0.01, 0.5, 0.99];
	const elevationFractions = [0.05, 0.5, 0.95];
	return elevationFractions.flatMap((z) =>
		horizontalFractions.flatMap((y) =>
			horizontalFractions.map((x) => ({
				x: bounds.x + bounds.width * x,
				y: bounds.y + bounds.height * y,
				elevation: bottom + height * z,
				level: document.level,
			})),
		),
	);
}

function getTokenVolumeCorners(subject) {
	const document = subject?.document ?? subject;
	const bounds = getTokenBounds(subject);
	if (document?.documentName !== 'Token' || !bounds) return [];
	const bottom = Number(document.elevation ?? 0);
	const depth = Number(document.depth);
	const height = (Number.isFinite(depth) && depth > 0 ? depth : 1) * canvas.grid.distance * (resolveIsProne(subject) ? 0.5 : 1);
	const inset = Math.min(Math.max(1, canvas.grid.size * 0.01), bounds.width / 2, bounds.height / 2);
	const xs = [bounds.left + inset, bounds.right - inset];
	const ys = [bounds.top + inset, bounds.bottom - inset];
	const zs = [bottom + height * 0.05, bottom + height * 0.95];
	return xs.flatMap((x) => ys.flatMap((y) => zs.map((elevation) => ({ x, y, elevation, level: document.level }))));
}

function effectiveUncoveredSamples(uncovered, tokenBlocked, total) {
	if (!tokenBlocked || game.system?.id !== 'dnd5e') return uncovered;
	return Math.max(uncovered, Math.min(uncovered + tokenBlocked, total / 2));
}

function measureCornerCover(source, target, { type, includeSurfaces, tokenCover, peekOrigins = [] }) {
	const corners = getTokenVolumeCorners(source);
	const center = getVisibilityPoint(source);
	const document = source?.document ?? source;
	const xyPoints = new Map(corners.map((corner) => [`${corner.x},${corner.y}`, corner]));
	const origins = [...corners.filter((corner) => {
		const anchor = { ...getSourceSampleAnchor(document, center, xyPoints, corner.elevation), level: document.level };
		return !hasBlockingWallCollision(anchor, corner, type, getWallCollisionOptions(source))
			&& (!includeSurfaces || !hasBlockingSurfaceCollision(anchor, corner, type));
	}), ...peekOrigins];
	const destinations = getTokenVolumeCorners(target);
	let best = { origin: null, results: [], uncoveredSamples: 0, totalSamples: destinations.length };
	let bestScore = -1;
	for (const origin of origins) {
		const results = destinations.map((destination) => {
			const wallCollision = hasBlockingWallCollision(origin, destination, type, getWallCollisionOptions(source));
			const surfaceCollision = !wallCollision && includeSurfaces && hasBlockingSurfaceCollision(origin, destination, type);
			const tokenCollision = !wallCollision && !surfaceCollision && tokenCover && hasBlockingTokenCollision(origin, destination, source, target);
			return { origin, destination, wallCollision, surfaceCollision, tokenCollision, visible: !wallCollision && !surfaceCollision && !tokenCollision };
		});
		const uncoveredSamples = results.filter((result) => result.visible).length;
		const score = effectiveUncoveredSamples(uncoveredSamples, results.filter((result) => result.tokenCollision).length, destinations.length);
		if (score > bestScore || (score === bestScore && uncoveredSamples > best.uncoveredSamples)) {
			bestScore = score;
			best = { origin, results, uncoveredSamples, totalSamples: destinations.length };
		}
	}
	return best;
}
function getReachableTokenVisibilityPoints(subject) {
	const document = subject?.document ?? subject;
	const samples = getTokenVisibilityPoints(subject);
	if (document?.documentName !== 'Token') return samples;
	const origin = getVisibilityPoint(subject);
	const xyPoints = new Map(samples.map((sample) => [`${sample.x},${sample.y}`, sample]));
	const anchors = new Map();
	return samples.filter((sample) => {
		if (sample.x === origin.x && sample.y === origin.y) return true;
		if (!anchors.has(sample.elevation)) anchors.set(sample.elevation, getSourceSampleAnchor(document, origin, xyPoints, sample.elevation));
		return !getCachedCollision(anchors.get(sample.elevation), sample, 'sight');
	});
}

export function testVisibility(source, target) {
	const origin = getVisibilityPoint(source);
	const destination = getVisibilityPoint(target);
	return !hasBlockingWallCollision(origin, destination, 'sight', getWallCollisionOptions(source));
}

function showVisibilitySampleRays(origin, results, options) {
	const config = options === true ? {} : options;
	const duration = Math.max(0, Number(config.duration ?? 3)) * 1000;
	const limits = {
		true: Math.max(0, Math.floor(Number(config.success ?? 5))),
		false: Math.max(0, Math.floor(Number(config.fail ?? 5))),
	};
	if (!duration || (!limits.true && !limits.false)) return;

	const graphics = canvas.controls?.addChild(new PIXI.Graphics());
	if (!graphics) return;
	graphics.eventMode = 'none';
	const drawn = { true: 0, false: 0 };
	for (const { destination, visible, origin: resultOrigin } of results) {
		if (drawn[visible] >= limits[visible]) continue;
		drawn[visible]++;
		const color = visible ? 0x00ff00 : 0xff0000;
		const rayOrigin = resultOrigin ?? origin;
		graphics.lineStyle(2, color, 0.8).moveTo(rayOrigin.x, rayOrigin.y).lineTo(destination.x, destination.y);
		graphics.beginFill(color, 0.9).drawCircle(destination.x, destination.y, 3).endFill();
	}
	setTimeout(() => {
		if (!graphics.destroyed) graphics.destroy({ children: true });
	}, duration);
}

function logVisibilityDebug(source, target, calculationMode, origins, samples, measurements, options, coverDetails = null) {
	const describeToken = (subject) => {
		const document = subject?.document ?? subject;
		return {
			id: document?.id,
			name: document?.name,
			x: document?.x,
			y: document?.y,
			elevation: document?.elevation,
			width: document?.width,
			height: document?.height,
			depth: document?.depth,
			level: document?.level,
		};
	};
	const sourcePoint = getVisibilityPoint(source);
	const targetPoint = getVisibilityPoint(target);
	const dxPixels = targetPoint.x - sourcePoint.x;
	const dyPixels = targetPoint.y - sourcePoint.y;
	const distanceScale = canvas.grid.distance / canvas.grid.size;
	const rays = measurements.flatMap(({ origin, results }) => results.map((result) => {
		const originLevel = canvas.scene.levels.get(origin.level) ?? canvas.level;
		const destinationLevel = canvas.scene.levels.get(result.destination.level) ?? originLevel;
		return {
			origin,
			destination: result.destination,
			transition: getLevelTransition(origin, result.destination, originLevel, destinationLevel),
			wallCollision: result.wallCollision,
			surfaceCollision: result.surfaceCollision,
			visible: result.visible,
		};
	}));
	const describeRay = ({ origin, destination, transition, wallCollision, surfaceCollision, visible }) => ({
		origin,
		destination,
		transition,
		wallCollision,
		surfaceCollision,
		visible,
	});
	const wallIntersections = Array.from(canvas.scene.walls).flatMap((wall) => {
		const [x1, y1, x2, y2] = wall.c;
		const intersections = [true, false].flatMap((visible) => rays.filter((ray) => ray.visible === visible && (visible || ray.wallCollision)).flatMap((ray) => {
			const point = foundry.utils.lineSegmentIntersection(ray.origin, ray.destination, { x: x1, y: y1 }, { x: x2, y: y2 });
			if (!point) return [];
			const elevation = ray.origin.elevation + (ray.destination.elevation - ray.origin.elevation) * point.t0;
			return [{ ...describeRay(ray), point: { x: point.x, y: point.y }, elevation, blocksAtElevation: wallBlocksAtElevation(wall, elevation) }];
		}).slice(0, 5));
		return intersections.length ? [{ id: wall.id, name: wall.name, coordinates: wall.c, sight: wall.sight, levels: Array.from(wall.levels), heights: getWallElevationRanges(wall), intersections }] : [];
	});
	console.log(JSON.stringify({
		waves: 'measureVisibility',
		calculationMode,
		source: describeToken(source),
		target: describeToken(target),
		horizontal: {
			dx: dxPixels * distanceScale,
			dy: dyPixels * distanceScale,
			distance: Math.hypot(dxPixels, dyPixels) * distanceScale,
			units: canvas.scene.grid.units,
		},
		options,
		coverDetails,
		combat: { started: Boolean(game.combat?.started), activeTokenId: game.combat?.combatant?.tokenId ?? null, sourceTurn: isSourceTurn(source) },
		levels: Array.from(canvas.scene.levels, (level) => ({ id: level.id, name: level.name, elevation: level.elevation })),
		surfaces: canvas.scene.getSurfaces({ type: options.type }).map((surface) => ({
			key: surface.key,
			elevation: surface.elevation,
			region: surface.region.id,
			regionName: surface.region.name,
			regionElevation: surface.region.elevation,
			levels: Array.from(surface.region.levels ?? []),
		})),
		wallIntersections,
		counts: {
			origins: origins.length,
			samples: samples.length,
			rays: rays.length,
			visible: rays.filter((ray) => ray.visible).length,
			wallBlocked: rays.filter((ray) => ray.wallCollision).length,
			surfaceBlocked: rays.filter((ray) => ray.surfaceCollision).length,
		},
		visibleOrigins: measurements.filter((measurement) => measurement.visibleSamples).slice(0, 5).map((measurement) => ({ origin: measurement.origin, visibleSamples: measurement.visibleSamples })),
		visibleRays: rays.filter((ray) => ray.visible).slice(0, 5).map(describeRay),
		wallBlockedRays: rays.filter((ray) => ray.wallCollision).slice(0, 5).map(describeRay),
		surfaceBlockedRays: rays.filter((ray) => ray.surfaceCollision).slice(0, 5).map(describeRay),
	}));
}
export function measureVisibility(source, target, { showTestSamples = false, type = 'sight', includeSurfaces = true, ignoreHidden = false, usePeeking } = {}) {
	// Validate both scenes before using the active canvas collision backends.
	getVisibilityPoint(source);
	getVisibilityPoint(target);
	const sampledMode = (game.settings?.get(MODULE_ID, 'visibilityCalculationMode') ?? 'foundry') === 'sampled';
	if (!sampledMode) {
		const origin = getVisibilityPoint(source);
		const destination = getVisibilityPoint(target);
		const wallCollision = hasBlockingWallCollision(origin, destination, type, getWallCollisionOptions(source));
		const surfaceCollision = !wallCollision && includeSurfaces && hasBlockingSurfaceCollision(origin, destination, type);
		const visible = !wallCollision && !surfaceCollision;
		const hidden = !ignoreHidden && resolveIsHidden(target);
		const detected = visible && !hidden;
		if (showTestSamples) {
			const results = [{ destination, wallCollision, surfaceCollision, visible }];
			showVisibilitySampleRays(origin, results, showTestSamples);
			logVisibilityDebug(source, target, 'foundry', [origin], [destination], [{ origin, results }], { type, includeSurfaces });
		}
		return {
			visible, detected, attackable: detected, attackableInTurn: detected, hidden,
			percentage: visible ? 100 : 0, cover: null, coverCalculationMode: null, coverBonus: 0,
			visibleSamples: Number(visible), uncoveredSamples: Number(visible), totalSamples: 1, totalCoverSamples: 1, origin: { ...origin },
			peekUsed: false, peekDirection: null,
			originX: origin.x, originY: origin.y, originElevation: origin.elevation,
			peek: { used: false, direction: null }, baseVisibleSamples: Number(visible),
		};
	}
	const includePeeking = usePeeking !== false && canSourcePeek(source);
	const origins = getVisionOrigins(source, { includePeeking });
	const samples = getReachableTokenVisibilityPoints(target);
	const measurements = origins.map((origin) => {
		const results = samples.map((destination) => {
			const wallCollision = hasBlockingWallCollision(origin, destination, type, getWallCollisionOptions(source));
			const surfaceCollision = !wallCollision && includeSurfaces && hasBlockingSurfaceCollision(origin, destination, type);
			return { destination, wallCollision, surfaceCollision, visible: !wallCollision && !surfaceCollision };
		});
		return { origin, results, visibleSamples: results.reduce((count, result) => count + result.visible, 0) };
	});
	const combineMeasurements = (candidates) => {
		const results = samples.map((destination, index) => {
			const measurement = candidates.find((candidate) => candidate.results[index].visible);
			return { destination, visible: Boolean(measurement), origin: measurement?.origin };
		});
		return { results, visibleSamples: results.reduce((count, result) => count + result.visible, 0) };
	};
	const baseMeasurement = combineMeasurements(measurements.filter((candidate) => !candidate.origin.peek));
	const measurement = combineMeasurements(measurements);
	const { results, visibleSamples } = measurement;
	const peekUsed = visibleSamples > baseMeasurement.visibleSamples;
	const origin = (peekUsed ? results.find((result) => result.visible && result.origin?.peek)?.origin : null) ?? results.find((result) => result.visible)?.origin ?? origins[0];
	const tokenCover = game.settings?.get(MODULE_ID, 'tokenCover') ?? false;
	const coverCalculationMode = game.settings?.get(MODULE_ID, 'coverCalculationMode') ?? 'sampled3d';
	const coverResults = coverCalculationMode === 'corners3d' ? null : samples.map((destination, index) => {
		const candidates = measurements.filter((candidate) => candidate.results[index].visible);
		const candidate = candidates.find((candidate) => !tokenCover || !hasBlockingTokenCollision(candidate.origin, destination, source, target));
		const blocked = measurements[0]?.results[index];
		return {
			origin: candidate?.origin ?? candidates[0]?.origin ?? measurements[0]?.origin,
			destination,
			wallCollision: !candidates.length && Boolean(blocked?.wallCollision),
			surfaceCollision: !candidates.length && Boolean(blocked?.surfaceCollision),
			tokenCollision: candidates.length > 0 && !candidate,
			visible: Boolean(candidate),
		};
	});
	const coverMeasurement = coverCalculationMode === 'corners3d'
		? measureCornerCover(source, target, { type, includeSurfaces, tokenCover, peekOrigins: origins.filter((candidate) => candidate.peek) })
		: {
			origin: null,
			results: coverResults,
			uncoveredSamples: coverResults.filter((result) => result.visible).length,
			totalSamples: samples.length,
		};
	const { uncoveredSamples, totalSamples: totalCoverSamples } = coverMeasurement;
	const coverDetails = {
		origin: coverMeasurement.origin ? { ...coverMeasurement.origin } : null,
		unreachableSamples: coverMeasurement.results.length ? 0 : totalCoverSamples,
		wallBlockedSamples: coverMeasurement.results.filter((result) => result.wallCollision).length,
		surfaceBlockedSamples: coverMeasurement.results.filter((result) => result.surfaceCollision).length,
		tokenBlockedSamples: coverMeasurement.results.filter((result) => result.tokenCollision).length,
		uncoveredSamples,
		totalSamples: totalCoverSamples,
		...(showTestSamples ? { rays: coverMeasurement.results } : {}),
	};
	const totalSamples = samples.length;
	const percentage = totalCoverSamples ? (uncoveredSamples / totalCoverSamples) * 100 : 0;
	const effectiveUncovered = effectiveUncoveredSamples(uncoveredSamples, coverDetails.tokenBlockedSamples, totalCoverSamples);
	const cover =
		effectiveUncovered === 0 ? 'total'
		: effectiveUncovered <= totalCoverSamples / 4 ? 'threeQuarters'
		: effectiveUncovered <= totalCoverSamples / 2 ? 'half'
		: 'none';
	const visible = visibleSamples > 0;

	const hidden = !ignoreHidden && resolveIsHidden(target);
	const detected = visible && !hidden;
	const attackable = detected && cover !== 'total';
	const sourceTurn = isSourceTurn(source);
	const attackableInTurn = attackable && (!peekUsed || sourceTurn);
	if (showTestSamples) {
		showVisibilitySampleRays(origin, coverMeasurement.results, showTestSamples);
		logVisibilityDebug(source, target, 'sampled', origins, samples, measurements, { type, includeSurfaces, includePeeking }, coverDetails);
	}
	return {
		visible,
		detected,
		attackable,
		attackableInTurn,
		hidden,
		percentage,
		cover,
		coverCalculationMode,
		coverDetails,
		coverBonus:
			cover === 'threeQuarters' ? 5
			: cover === 'half' ? 2
			: 0,
		visibleSamples,
		uncoveredSamples,
		totalSamples,
		totalCoverSamples,
		origin: { ...origin },
		peekUsed,
		peekDirection: peekUsed ? origin.direction : null,
		originX: origin.x,
		originY: origin.y,
		originElevation: origin.elevation,
		peek: {
			used: peekUsed,
			direction: peekUsed ? origin.direction : null,
		},
		baseVisibleSamples: baseMeasurement.visibleSamples,
	};
}

export function getIssueReportData(source, target, options = {}) {
	if (!source && !target) {
		const controlled = canvas.tokens.controlled;
		if (controlled.length === 1 && game.user.targets.size === 1) {
			source = controlled[0];
			target = Array.from(game.user.targets)[0];
		} else if (controlled.length === 2) [source, target] = controlled;
	}
	if (!source || !target) throw new Error('Control one source token and target one token, or control exactly two tokens.');
	const scene = canvas.scene;
	const describeToken = (subject) => {
		const document = subject.document ?? subject;
		const object = subject.document ? subject : document.object;
		return {
			id: document.id, name: document.name, x: document.x, y: document.y,
			elevation: document.elevation, width: document.width, height: document.height, depth: document.depth, level: document.level,
			hidden: document.hidden,
			flags: document.flags?.[MODULE_ID] ?? {},
			statuses: Array.from(document.actor?.statuses ?? []),
			sight: document.sight,
			detectionModes: document.detectionModes,
			rendered: object ? { visible: object.visible, isVisible: object.isVisible, filter: object.detectionFilter?.constructor?.name ?? null } : null,
			visionSource: object?.vision ? { active: object.vision.active, data: object.vision.data } : null,
		};
	};
	const settingKeys = [
		'newWallHeightMode', 'visibilityCalculationMode', 'peekingMode', 'visibilitySampleMode', 'coverCalculationMode', 'tokenCover',
		'visionSourceMode', 'eyeHeightPercent', 'eyeTolerancePercent', 'eyeSampleCount',
		'showPassableWallOverlay', 'synchronizeTokenLevel', 'performanceDebug',
	];
	return {
		waves: 'issueReport',
		isGM: game.user.isGM,
		viewedLevel: canvas.level?.id,
		combat: { started: Boolean(game.combat?.started), activeTokenId: game.combat?.combatant?.tokenId ?? null, sourceTurn: isSourceTurn(source), targetTurn: isSourceTurn(target) },
		versions: {
			foundry: game.version,
			system: { id: game.system.id, version: game.system.version },
			waves: game.modules.get(MODULE_ID)?.version,
		},
		activeModules: Array.from(game.modules.values()).filter((module) => module.active).map((module) => ({ id: module.id, version: module.version })),
		tokens: { source: describeToken(source), target: describeToken(target) },
		options: { type: options.type ?? 'sight', includeSurfaces: options.includeSurfaces ?? true, usePeeking: options.usePeeking },
		scene: {
			id: scene.id,
			name: scene.name,
			grid: { type: scene.grid.type, size: scene.grid.size, distance: scene.grid.distance, units: scene.grid.units },
			levels: Array.from(scene.levels, (level) => ({ id: level.id, name: level.name, elevation: level.elevation, visibility: level.visibility })),
			environment: scene.environment,
			tiles: Array.from(scene.tiles, (tile) => ({ id: tile.id, elevation: tile.elevation, levels: Array.from(tile.levels), hidden: tile.hidden, restrictions: tile.restrictions })),
			surfaces: scene.getSurfaces({ type: options.type ?? 'sight' }).map((surface) => ({
				elevation: surface.elevation,
				region: surface.region.id,
				regionName: surface.region.name,
				regionElevation: surface.region.elevation,
				levels: Array.from(surface.region.levels ?? []),
			})),
			walls: Array.from(scene.walls, (wall) => ({
				id: wall.id,
				coordinates: wall.c,
				levels: Array.from(wall.levels),
				heights: getWallElevationRanges(wall),
				move: wall.move,
				sight: wall.sight,
				light: wall.light,
				direction: wall.dir,
				threshold: wall.threshold,
				door: wall.door,
				doorState: wall.ds,
			})),
		},
		settings: Object.fromEntries(settingKeys.map((key) => [key, game.settings.get(MODULE_ID, key)])),
		visibility: measureVisibility(source, target, { ...options, showTestSamples: false }),
		reverseVisibility: measureVisibility(target, source, { ...options, showTestSamples: false }),
	};
}
let heightVisibilityCache = new Map();
let heightIlluminationCache = new Map();
let heightSightDetectionFilter;
let heightLightDetectionFilter;
let movementVisibilityCache = new Map();
let collisionCache = new Map();
let sampledVisionSources = new Map();
const sourceAnchorHistory = new Map();
const movingTokens = new Map();
const KEYBOARD_VISION_IDLE_MS = 200;

function isTokenMovementInProgress() {
	if (movingTokens.size) return true;
	if (canvas.tokens?.preview?.children?.length) return true;
	return false;
}

function getHeightDetectionFilter(type) {
	const current = type === 'light' ? heightLightDetectionFilter : heightSightDetectionFilter;
	if (current) return current;
	const filter = foundry.canvas.rendering.filters.OutlineOverlayFilter.create({
		outlineColor: type === 'light' ? [1, 0.65, 0, 1] : [0, 0.85, 1, 1],
		knockout: true,
	});
	if (type === 'light') heightLightDetectionFilter = filter;
	else heightSightDetectionFilter = filter;
	return filter;
}
function getMovementVisibilityKey(detectionMode, visionSource, target) {
	const sourceId = visionSource.object?.document?.uuid ?? visionSource.object?.id;
	const targetId = target.document?.uuid ?? target.id;
	return `${detectionMode.id}:${sourceId}:${targetId}:${visionSource.constructor.sourceType ?? 'sight'}`;
}

function isSourceTurn(source) {
	const sourceDocument = source?.document ?? source;
	return !game.combat?.started || game.combat.combatant?.tokenId === sourceDocument?.id;
}

function canSourcePeek(source) {
	return (game.settings?.get(MODULE_ID, 'peekingMode') ?? 'disabled') === 'auto' && isSourceTurn(source);
}

function prioritizeAutomaticSamples(samples, reference, limit) {
	const groups = new Map();
	for (const sample of samples) {
		const key = `${sample.x}:${sample.y}`;
		if (!groups.has(key)) groups.set(key, []);
		groups.get(key).push(sample);
	}
	return Array.from(groups.values())
		.sort((a, b) => Math.hypot(a[0].x - reference.x, a[0].y - reference.y) - Math.hypot(b[0].x - reference.x, b[0].y - reference.y))
		.flatMap((group) => {
			const sorted = group.toSorted((a, b) => a.elevation - b.elevation);
			return [sorted[0], sorted[Math.floor((sorted.length - 1) / 2)], sorted.at(-1)].filter((sample, index, selected) => selected.indexOf(sample) === index);
		})
		.slice(0, limit);
}

function getAutomaticVisionOrigins(source, target) {
	const includePeeking = canSourcePeek(source);
	const origins = getVisionOrigins(source, { includePeeking });
	const reference = getVisibilityPoint(target);
	const base = prioritizeAutomaticSamples(origins.filter((origin) => !origin.peek), reference, 18);
	const peeking = includePeeking ? prioritizeAutomaticSamples(origins.filter((origin) => origin.peek), reference, 9) : [];
	return [...base, ...peeking];
}

function getAutomaticTargetSamples(source, target) {
	return prioritizeAutomaticSamples(getReachableTokenVisibilityPoints(target), getVisibilityPoint(source), 27);
}

function getCachedCollision(origin, destination, type, surface = false, options = {}) {
	const key = `${surface ? 'surface' : 'wall'}:${type}:${origin.level ?? canvas.level?.id}:${destination.level ?? canvas.level?.id}:${origin.x}:${origin.y}:${origin.elevation}:${destination.x}:${destination.y}:${destination.elevation}:${options.useThreshold ?? (type === 'sight' || type === 'light' || type === 'darkness')}:${options.externalRadius ?? 0}:${options.priority ?? 0}`;
	if (collisionCache.has(key)) return collisionCache.get(key);
	const collision = surface ? hasBlockingSurfaceCollision(origin, destination, type) : hasBlockingWallCollision(origin, destination, type, options);
	collisionCache.set(key, collision);
	return collision;
}

function hasAnySampledVisibility(source, target, type, options = getWallCollisionOptions(source)) {
	if ((game.settings?.get(MODULE_ID, 'visibilityCalculationMode') ?? 'foundry') !== 'sampled') {
		const origin = getVisibilityPoint(source);
		const destination = getVisibilityPoint(target);
		return !hasBlockingWallCollision(origin, destination, type, options) && !hasBlockingSurfaceCollision(origin, destination, type);
	}
	const origins = getAutomaticVisionOrigins(source, target);
	const samples = getAutomaticTargetSamples(source, target);
	for (const origin of origins) {
		for (const destination of samples) {
			if (getCachedCollision(origin, destination, type, false, options)) continue;
			if (getCachedCollision(origin, destination, type, true)) continue;
			return true;
		}
	}
	return false;
}

function isPointWithinLightSource(source, point) {
	const origin = source.origin;
	const radius = Number(source.radius ?? source.data?.radius ?? 0);
	if (!origin || radius <= 0) return false;
	const elevationScale = canvas.grid.size / canvas.grid.distance;
	const dz = (point.elevation - origin.elevation) * elevationScale;
	if (Math.hypot(point.x - origin.x, point.y - origin.y, dz) > radius) return false;
	const angle = Number(source.data?.angle ?? 360);
	if (angle >= 360) return true;
	const direction = Math.toDegrees(Math.atan2(point.y - origin.y, point.x - origin.x));
	const minimum = Number(source.data?.rotation ?? 0) + 90 - angle / 2;
	return (((direction - minimum) % 360) + 360) % 360 <= angle;
}

function getAmbientLightLevel(document, scene) {
	let selected, fallback, rank = Infinity;
	for (const id of document.levels.size ? document.levels : scene.levels.keys()) {
		const level = scene.levels.get(id);
		if (!level) continue;
		fallback ??= level;
		const { bottom, top } = level.elevation;
		const elevation = document.elevation;
		if (elevation < bottom || elevation > top) continue;
		// Prefer interiors, then bottom boundaries, then top boundaries, independent of the viewer.
		const candidateRank = bottom < elevation && elevation < top ? 0 : bottom === elevation ? 1 : 2;
		if (candidateRank >= rank) continue;
		selected = level;
		rank = candidateRank;
	}
	return (selected ?? fallback)?.id ?? null;
}

function getDocumentLightSources(scene) {
	const sources = [];
	const scale = scene.grid.size / scene.grid.distance;
	const darkness = canvas.darknessLevel ?? scene.environment.darknessLevel;
	for (const document of [...scene.lights, ...scene.tokens]) {
		const token = document.documentName === 'Token';
		const config = token ? document.light : document.config;
		if (document.hidden || !config?.angle || !(config.dim || config.bright)) continue;
		if (darkness < config.darkness.min || darkness > config.darkness.max) continue;
		if (token && document.hasStatusEffect(CONFIG.specialStatusEffects.BURROW)) continue;
		const externalRadius = token ? getWallCollisionOptions(document).externalRadius : 0;
		const radius = Math.max(config.dim, config.bright) * scale + externalRadius;
		if (radius <= 0) continue;
		const origin = token ? { ...document.getLightOrigin(), level: document.level } : {
			x: document.x, y: document.y, elevation: document.elevation,
			level: getAmbientLightLevel(document, scene),
		};
		sources.push({
			origin, radius, externalRadius, walls: token || document.walls,
			negative: config.negative, priority: config.priority ?? 0,
			data: { angle: config.angle, rotation: document.rotation },
		});
	}
	// Retain global and third-party sources which have no embedded light document.
	for (const source of canvas.effects.lightSources) {
		if (['AmbientLight', 'Token'].includes(source.object?.document?.documentName)) continue;
		if (!source.active || source.suppression?.darkness) continue;
		sources.push({
			origin: source.origin, radius: source.radius, data: source.data,
			walls: source.data?.walls ?? true, externalRadius: source.data?.externalRadius ?? 0,
			priority: source.priority ?? 0, negative: false,
		});
	}
	return sources;
}

function lightReachesPoint(source, destination) {
	const type = source.negative ? 'darkness' : 'light';
	return isPointWithinLightSource(source, destination)
		&& (!source.walls || !getCachedCollision(source.origin, destination, type, false, { externalRadius: source.externalRadius, priority: source.priority }))
		&& !getCachedCollision(source.origin, destination, type, true)
		&& !hasBlockingTileLightCollision(source.origin, destination);
}

export function isHeightAwareIlluminated(target) {
	// Validate scene ownership even when a cached result exists.
	getVisibilityPoint(target);
	const targetId = target.document?.uuid ?? target.id;
	if (heightIlluminationCache.has(targetId)) return heightIlluminationCache.get(targetId);
	const samples = getReachableTokenVisibilityPoints(target);
	const sources = getDocumentLightSources(canvas.scene);
	// Resolve stronger sources first; darkness wins equal-priority light/darkness ties.
	sources.sort((a, b) => b.priority - a.priority || Number(Boolean(b.negative)) - Number(Boolean(a.negative)));
	const active = [];
	for (const source of sources) {
		if (active.some((other) => Boolean(other.negative) !== Boolean(source.negative) && lightReachesPoint(other, source.origin))) continue;
		active.push(source);
	}
	const illuminated = samples.some((destination) => {
		const strongest = active.find((source) => lightReachesPoint(source, destination));
		return strongest && !strongest.negative;
	});
	heightIlluminationCache.set(targetId, illuminated);
	return illuminated;
}
function hasMatchingSurfaceFootprint(point, reference, level) {
	for (const surface of canvas.scene.getSurfaces({ type: 'sight', level })) {
		const elevation = surface.elevation;
		const pointInside = surface.region.polygonTree.testPoint({ x: point.x, y: point.y, elevation }, 0.75);
		const referenceInside = surface.region.polygonTree.testPoint({ x: reference.x, y: reference.y, elevation }, 0.75);
		if (pointInside !== referenceInside) return false;
	}
	return true;
}
function createSampledVisionSources(token, suffix = 'waves') {
	const data = token._getVisionSourceData();
	const coreOrigin = token.document.getVisionOrigin();
	return getVisionOrigins(token, { includePeeking: false })
		.filter((origin) => hasMatchingSurfaceFootprint(origin, coreOrigin, token.document.level))
		.filter((origin) => !(origin.x.almostEqual(coreOrigin.x) && origin.y.almostEqual(coreOrigin.y) && origin.elevation.almostEqual(coreOrigin.elevation)))
		.map((origin, index) => {
			const source = new CONFIG.Canvas.visionSourceClass({ sourceId: `${token.sourceId}.${suffix}.${index}`, object: token });
			source.initialize({ ...data, x: origin.x, y: origin.y, elevation: origin.elevation, level: origin.level ?? data.level });
			return source;
		});
}

function getSampledVisionSources(visionSource) {
	const token = visionSource.object;
	if (!token?.document || isTokenMovementInProgress()) return [];
	const key = token.document.uuid;
	if (!sampledVisionSources.has(key)) sampledVisionSources.set(key, createSampledVisionSources(token));
	return sampledVisionSources.get(key);
}

function drawSampledVision(visibility) {
	if ((game.settings?.get(MODULE_ID, 'visibilityCalculationMode') ?? 'foundry') !== 'sampled') return;
	if (isTokenMovementInProgress()) return;
	for (const visionSource of canvas.effects.visionSources) {
		if (!visionSource.active || visionSource.isBlinded || visionSource.isPreview) continue;
		for (const source of getSampledVisionSources(visionSource)) {
			if (source.radius > 0) visibility.vision.sight.drawShape(source.shape);
			if (source.lightRadius > 0) visibility.vision.light.mask.drawShape(source.light);
		}
	}
}
function getCachedHeightVisibility(visionSource, target) {
	const type = visionSource.constructor.sourceType ?? 'sight';
	const sourceId = visionSource.object?.document?.uuid ?? visionSource.object?.id;
	const targetId = target.document?.uuid ?? target.id;
	const key = `${sourceId}:${targetId}:${type}`;
	if (heightVisibilityCache.has(key)) return heightVisibilityCache.get(key);
	const visible = profile('hasAnySampledVisibility', () => hasAnySampledVisibility(visionSource.object, target, type, getWallCollisionOptions(visionSource)));
	heightVisibilityCache.set(key, visible);
	return visible;
}

function getFogIlluminationState() {
	const { darknessLevel, globalLightSource } = canvas.environment ?? {};
	const lights = new Map();
	for (const [id, source] of canvas.effects?.lightSources?.entries() ?? []) {
		if (source !== globalLightSource && source.hasActiveLayer && !source.isPreview) lights.set(id, source.shape);
	}
	if (!globalLightSource?.active) return { darknessLevel, lights, regions: [] };
	const { min, max } = globalLightSource.data.darkness;
	const meshes = canvas.visibility?.vision?.light?.global?.meshes?.children;
	if (!meshes) return { darknessLevel, lights };
	const regions = [];
	for (const mesh of meshes) {
		if (!mesh.visible || !mesh.renderable) continue;
		const tree = mesh.region?.animationState?.polygonTree;
		const elevation = mesh.region?.document?.elevation;
		if (!tree || !elevation || !mesh.shader) return { darknessLevel, lights };
		const level = mesh.shader.darknessLevel;
		const { bottom, top, topInclusive } = elevation;
		// The mesh order determines how brightening and erasing regions combine.
		regions.push({ name: mesh.name, tree, bottom, top, topInclusive, illuminated: level >= min && level <= max });
	}
	return { darknessLevel, lights, regions, global: { min, max, shape: globalLightSource.shape } };
}

function sameFogLightShape(a, b) {
	if (a === b) return true;
	const ap = a?.points ?? a;
	const bp = b?.points ?? b;
	return Array.isArray(ap) && Array.isArray(bp) && ap.length === bp.length && ap.every((point, index) => point === bp[index]);
}

function fogBoundsOverlap(a, b) {
	return !a || !b || (a.left <= b.right && b.left <= a.right && a.top <= b.bottom && b.top <= a.bottom);
}

function hasSameFogGlobalIllumination(previous, current, bounds) {
	if (previous.darknessLevel !== current.darknessLevel || !previous.regions || !current.regions) return false;
	const beforeGlobal = previous.global;
	const afterGlobal = current.global;
	if (beforeGlobal?.min !== afterGlobal?.min || beforeGlobal?.max !== afterGlobal?.max
		|| !sameFogLightShape(beforeGlobal?.shape, afterGlobal?.shape)) return false;
	if (!previous.regions.length && !current.regions.length) return true;
	const overlapsMask = ({ tree }) => fogBoundsOverlap(tree.bounds, bounds);
	const beforeRegions = previous.regions.filter(overlapsMask);
	const afterRegions = current.regions.filter(overlapsMask);
	return beforeRegions.length === afterRegions.length && beforeRegions.every((before, index) => {
		const after = afterRegions[index];
		return before.name === after.name && before.tree === after.tree && before.illuminated === after.illuminated
			&& before.bottom === after.bottom && before.top === after.top && before.topInclusive === after.topInclusive;
	});
}

function getFogLightPath(shape) {
	if (Array.isArray(shape)) shape = new PIXI.Polygon(shape);
	const path = shape?.toClipperPoints?.({ scalingFactor: CONST.CLIPPER_SCALING_FACTOR });
	if (path?.length && !ClipperLib.Clipper.Orientation(path)) path.reverse();
	return path;
}

function clipFogLightPaths(subject, clip, operation) {
	const { Clipper, PolyTree, PolyType, PolyFillType } = ClipperLib;
	const clipper = new Clipper();
	const result = new PolyTree();
	clipper.AddPaths(subject, PolyType.ptSubject, true);
	clipper.AddPaths(clip, PolyType.ptClip, true);
	clipper.Execute(operation, result, PolyFillType.pftNonZero, PolyFillType.pftNonZero);
	return result;
}

function drawQueuedFogLight(graphics, mask, previous, current) {
	const bounds = mask.bounds ?? mask.getBounds();
	const overlaps = shape => fogBoundsOverlap(shape?.bounds ?? shape?.getBounds?.(), bounds);
	let retainGlobal = hasSameFogGlobalIllumination(previous, current, bounds);
	const addedLights = [];
	if (retainGlobal) {
		for (const [id, shape] of current.lights) {
			if (sameFogLightShape(previous.lights.get(id), shape) || !overlaps(shape)) continue;
			const path = getFogLightPath(shape);
			if (path) addedLights.push(path);
			else retainGlobal = false;
		}
		if (retainGlobal && !addedLights.length) return graphics.drawShape(mask);
	}
	const previouslyLit = [];
	for (const shape of previous.lights.values()) {
		if (!overlaps(shape)) continue;
		const path = getFogLightPath(shape);
		if (path) previouslyLit.push(path);
	}
	const global = previous.global;
	// A darkening mesh can erase global light based on elevation. Only count the base polygon where that cannot happen.
	if (global && previous.darknessLevel >= global.min && previous.darknessLevel <= global.max
		&& previous.regions.every(region => region.illuminated || !fogBoundsOverlap(region.tree.bounds, bounds))) {
		const path = getFogLightPath(global.shape);
		if (path) previouslyLit.push(path);
	}
	const { ctDifference, ctIntersection } = ClipperLib.ClipType;
	const maskPath = [getFogLightPath(mask)];
	let replay;
	if (retainGlobal) {
		// Keep stable illumination, excluding areas that could only be lit by a new light footprint.
		const newlyLit = clipFogLightPaths(addedLights, previouslyLit, ctDifference);
		const excluded = ClipperLib.Clipper.PolyTreeToPaths(newlyLit);
		if (!excluded.length) return graphics.drawShape(mask);
		replay = clipFogLightPaths(maskPath, excluded, ctDifference);
	} else {
		// Foundry applies the current light mask during commit. Limit replay to known checkpoint illumination.
		if (!previouslyLit.length) return;
		replay = clipFogLightPaths(maskPath, previouslyLit, ctIntersection);
	}
	foundry.data.PolygonTree.fromClipperPolyTree(replay).drawShape(graphics);
}

export function registerHeightAwareVisibilityHooks() {
	let keyboardVisionTimer;
	let reuseSampledVisionOnInitialize = false;
	let lightingDarkness;
	const queuedKeyboardSteps = new Set();
	const pendingFogSamples = [];
	const queueFogEnabled = () => globalThis[MODULE_ID]?.fogFixQueue === true
		&& game.settings.get(MODULE_ID, 'visibilityCalculationMode') === 'sampled'
		&& game.settings.get('core', 'visionAnimation');
	const clearPendingFogSamples = (token) => {
		for (let index = pendingFogSamples.length - 1; index >= 0; index--) {
			const sample = pendingFogSamples[index];
			if (token && sample.token !== token) continue;
			pendingFogSamples.splice(index, 1);
			for (const source of sample.sources) source.destroy();
		}
	};
	const getDarknessEdgeSignature = () => {
		const edges = [];
		for (const source of canvas.effects?.darknessSources?.values() ?? []) {
			for (const { a, b, direction, sight, light, priority } of source.edges) {
				edges.push(`${a.x},${a.y},${b.x},${b.y},${direction},${sight},${light},${priority}`);
			}
		}
		return edges.sort().join('|');
	};
	const captureCompletedFogStep = (token, step) => {
		if (!step?.waypoint || step.captured) return false;
		const { x, y, elevation, level } = step.waypoint;
		const document = token.document;
		if (document.x !== x || document.y !== y || document.elevation !== elevation || document.level !== level) return false;
		step.captured = true;
		queuedKeyboardSteps.delete(step);
		const vision = token.vision;
		if (queueFogEnabled() && canvas.fog.fogExploration && vision?.active && vision.hasActiveLayer
			&& !vision.isBlinded && !vision.isPreview) {
			// Foundry has applied the completed pose and has yet to advance the chain.
			const sources = createSampledVisionSources(token, 'waves.queue');
			if (sources.length) {
				pendingFogSamples.push({
					token, vision, sources,
					darknessEdges: getDarknessEdgeSignature(),
					illumination: sources.some(source => source.lightRadius > 0) ? getFogIlluminationState() : null,
				});
				canvas.perception.update({ refreshVision: true });
			}
		}
		return true;
	};
	const cancelKeyboardVisionRefresh = () => {
		clearTimeout(keyboardVisionTimer);
		keyboardVisionTimer = undefined;
	};
	const invalidateHeightVisibilityCache = ({ reuseSampledVision = false } = {}) => {
		reuseSampledVisionOnInitialize = false;
		heightVisibilityCache = new Map();
		heightIlluminationCache = new Map();
		movementVisibilityCache = new Map();
		collisionCache = new Map();
		if (reuseSampledVision) return;
		for (const sources of sampledVisionSources.values()) for (const source of sources) source.destroy();
		sampledVisionSources = new Map();
	};
	const refreshSightSurfaces = () => {
		clearPendingFogSamples();
		invalidateHeightVisibilityCache();
		if (canvas.ready) canvas.perception.update({ initializeVision: true, refreshVision: true });
	};
	const finishMovementVision = (keyboard = false) => {
		cancelKeyboardVisionRefresh();
		if (!canvas.ready || movingTokens.size) return;
		wallHeightOverlayRefreshPending = true;
		// Step completion already invalidated the samples. Reuse any that Foundry's refresh rebuilt.
		reuseSampledVisionOnInitialize = keyboard;
		canvas.perception.update({ initializeVision: true, refreshVision: true });
	};
	Hooks.on('updateSetting', (setting) => {
		if (setting.key.startsWith(`${MODULE_ID}.`)) refreshSightSurfaces();
	});
	const hasSightSurface = (region) => region.behaviors.some((behavior) => behavior.type === 'defineSurface' && (behavior.system.sight || behavior.system.light));
	Hooks.on('visibilityRefresh', (visibility) => {
		drawSampledVision(visibility);
		if (!wallHeightOverlayRefreshPending || isTokenMovementInProgress()) return;
		wallHeightOverlayRefreshPending = false;
		refreshWallHeightOverlay();
	});
	Hooks.on('initializeLightSources', () => {
		const darkness = canvas.environment?.darknessLevel;
		// Moving priority lights also request initialization. Keep the completed poses in that batch.
		if (darkness !== lightingDarkness) clearPendingFogSamples();
		lightingDarkness = darkness;
		heightIlluminationCache = new Map();
		reuseSampledVisionOnInitialize = false;
	});
	Hooks.on('initializeVisionSources', () => {
		invalidateHeightVisibilityCache({ reuseSampledVision: reuseSampledVisionOnInitialize });
	});
	Hooks.on('applyTokenStatusEffect', refreshSightSurfaces);
	Hooks.on('canvasReady', () => {
		lightingDarkness = canvas.environment?.darknessLevel;
		invalidateHeightVisibilityCache();
		refreshWallHeightOverlay();
	});
	Hooks.on('canvasTearDown', () => {
		queuedKeyboardSteps.clear();
		clearPendingFogSamples();
		cancelKeyboardVisionRefresh();
		wallHeightOverlayRefreshPending = false;
		clearTileLightMeshes();
		invalidateHeightVisibilityCache();
		sourceAnchorHistory.clear();
		movingTokens.clear();
		clearWallHeightOverlay();
	});
	Hooks.on('controlToken', refreshWallHeightOverlay);
	Hooks.on('updateWall', () => {
		clearPendingFogSamples();
		invalidateHeightVisibilityCache();
		refreshWallHeightOverlay();
	});
	for (const hook of ['createWall', 'deleteWall', 'createToken', 'deleteToken', 'createLevel', 'updateLevel', 'deleteLevel']) {
		Hooks.on(hook, refreshSightSurfaces);
	}
	for (const hook of ['createRegion', 'updateRegion', 'deleteRegion']) {
		Hooks.on(hook, (region) => {
			if (hasSightSurface(region)) refreshSightSurfaces();
		});
	}
	for (const hook of ['createRegionBehavior', 'updateRegionBehavior', 'deleteRegionBehavior']) {
		Hooks.on(hook, (behavior, change) => {
			if (behavior.type === 'defineSurface' && (behavior.system.sight || behavior.system.light || ['system.sight', 'system.light'].some((field) => foundry.utils.hasProperty(change ?? {}, field)))) refreshSightSurfaces();
		});
	}
	for (const hook of ['createTile', 'updateTile', 'deleteTile']) Hooks.on(hook, () => {
		clearTileLightMeshes();
		refreshSightSurfaces();
	});
	for (const hook of ['createAmbientLight', 'updateAmbientLight', 'deleteAmbientLight', 'updateScene']) Hooks.on(hook, refreshSightSurfaces);
	Hooks.on('updateToken', (document, changed) => {
		if (!document.object) return refreshSightSurfaces();
		if (!pendingFogSamples.length) return;
		if ('light' in changed) clearPendingFogSamples();
		else if ('hidden' in changed) {
			// An emitter can affect other tokens' samples. Otherwise only its own samples are affected.
			const { dim, bright } = document.light;
			clearPendingFogSamples(dim || bright ? undefined : document.object);
		}
	});

	Hooks.on('updateCombat', (combat, change) => {
		if (!['round', 'turn', 'active'].some((field) => foundry.utils.hasProperty(change, field))) return;
		invalidateHeightVisibilityCache();
		canvas.perception.update({ initializeVision: true, refreshVision: true });
	});
	Hooks.on('deleteCombat', () => {
		invalidateHeightVisibilityCache();
		canvas.perception.update({ initializeVision: true, refreshVision: true });
	});
	libWrapper.register(
		MODULE_ID,
		'foundry.canvas.placeables.Token.prototype._onUpdate',
		function (wrapped, changed, options, userId) {
			const moved = ['x', 'y'].some((field) => foundry.utils.hasProperty(changed, field));
			const previousOrigin = moved ? { x: this.center.x, y: this.center.y } : null;
			const movement = moved || ['elevation', 'rotation', 'width', 'height', 'depth', 'level'].some((field) => foundry.utils.hasProperty(changed, field));
			const move = options._movement?.[this.id];
			const keyboard = move?.method === 'keyboard';
			const previousUpdate = movingTokens.get(this);
			if (moved) sourceAnchorHistory.set(this.document.uuid, previousOrigin);
			const movementUpdate = movement ? { token: this } : null;
			if (movement) {
				cancelKeyboardVisionRefresh();
				reuseSampledVisionOnInitialize = false;
				clearWallHeightOverlay();
				// A zero-duration movement can reach its waypoint inside the wrapped update.
				if (keyboard && options.animate !== false && queueFogEnabled()) {
					movementUpdate.waypoint = move.passed?.waypoints.at(-1);
				}
				movingTokens.set(this, movementUpdate);
			} else invalidateHeightVisibilityCache();
			const result = profile('Token._onUpdate', () => wrapped(changed, options, userId));
			if (movement) {
				const animation = this.movementAnimationPromise;
				if (animation && movementUpdate.waypoint) {
					movementUpdate.animation = animation;
					if (previousUpdate?.animation && !previousUpdate.captured && move.animation?.started === previousUpdate.animation) {
						queuedKeyboardSteps.add(previousUpdate);
					}
				}
				const completeMovement = () => {
					queuedKeyboardSteps.delete(movementUpdate);
					if (movingTokens.get(this) !== movementUpdate) return;
					movingTokens.delete(this);
					invalidateHeightVisibilityCache();
					if (movingTokens.size || !canvas.ready) return;
					if (!keyboard) return finishMovementVision();
					// Core may refresh on the final animation frame while Waves still skips sampled masks.
					if (globalThis[MODULE_ID]?.fogFix === true
						&& game.settings.get(MODULE_ID, 'visibilityCalculationMode') === 'sampled'
						&& game.settings.get('core', 'visionAnimation')) {
						canvas.perception.update({ refreshVision: true });
					}
					keyboardVisionTimer = setTimeout(() => finishMovementVision(true), KEYBOARD_VISION_IDLE_MS);
				};
				Promise.resolve(animation).then(completeMovement, completeMovement);
			}
			return result;
		},
		'WRAPPER',
	);
	libWrapper.register(
		MODULE_ID,
		'foundry.canvas.placeables.Token.prototype._onAnimationUpdate',
		function (wrapped, changed, context) {
			const result = wrapped(changed, context);
			if (globalThis[MODULE_ID]?.fogFixQueue !== true) return result;
			if (context.name !== this.movementAnimationName || context.time < context.duration) return result;
			const overlappingStep = movingTokens.size > 1 ? movingTokens.get(this) : undefined;
			if (!queuedKeyboardSteps.size && !overlappingStep?.waypoint) return result;
			for (const step of queuedKeyboardSteps) {
				if (step.token === this && captureCompletedFogStep(this, step)) return result;
			}
			// The ordinary step refresh skips sampled masks while another token is still moving.
			captureCompletedFogStep(this, overlappingStep);
			return result;
		},
		'WRAPPER',
	);
	libWrapper.register(
		MODULE_ID,
		'foundry.canvas.perception.FogManager.prototype.commit',
		function (wrapped, ...args) {
			if (!pendingFogSamples.length) return wrapped(...args);
			const mask = canvas.visibility.vision;
			if (!mask || !queueFogEnabled()) {
				clearPendingFogSamples();
				return wrapped(...args);
			}
			// A priority light can change darkness edges without changing the scene darkness level.
			const darknessEdges = getDarknessEdgeSignature();
			const validSamples = pendingFogSamples.filter(sample => sample.darknessEdges === darknessEdges);
			if (!validSamples.length) {
				clearPendingFogSamples();
				return wrapped(...args);
			}
			const illumination = validSamples.some(sample => sample.illumination) ? getFogIlluminationState() : null;
			const sight = new PIXI.LegacyGraphics();
			const light = new PIXI.LegacyGraphics();
			try {
				sight.blendMode = PIXI.BLEND_MODES.MAX_COLOR;
				sight.beginFill(0xFF0000);
				light.beginFill(0xFF0000);
				for (const sample of validSamples) {
					const { token, vision, sources } = sample;
					if (token.destroyed || token.vision !== vision || !vision.active || !vision.hasActiveLayer
						|| vision.isBlinded || vision.isPreview) continue;
					// Only the light-perception mask is composited with current illumination.
					for (const source of sources) {
						if (source.radius > 0) sight.drawShape(source.shape);
						if (source.lightRadius > 0) {
							drawQueuedFogLight(light, source.light, sample.illumination, illumination);
						}
					}
				}
				sight.endFill();
				light.endFill();
				// Attach the completed-step masks only while Foundry composites explored fog.
				mask.sight.addChild(sight);
				mask.light.mask.addChild(light);
				return wrapped(...args);
			} finally {
				sight.parent?.removeChild(sight);
				light.parent?.removeChild(light);
				sight.destroy();
				light.destroy();
				clearPendingFogSamples();
			}
		},
		'WRAPPER',
	);
	libWrapper.register(
		MODULE_ID,
		'foundry.canvas.geometry.ClockwiseSweepPolygon.prototype._testEdgeInclusion',
		function (wrapped, edge, edgeTypes) {
			return profile('ClockwiseSweepPolygon._testEdgeInclusion', () => {
				const included = wrapped(edge, edgeTypes);
				if (!included) return false;
				if (this.config.type === 'sight' || this.config.type === 'light') {
					if (this.config.wavesIntersectionElevation) return true;
					return wallBlocksAtElevation(edge.object, this.origin.elevation);
				}
				if (this.config.type !== 'move') return true;
				const document = this.config.source?.object?.document;
				if (document?.documentName !== 'Token') return true;
				const height = Math.max(Number(document.depth ?? 1), 1) * canvas.grid.distance;
				const bottom = Number(this.origin.elevation) - height / 2;
				return wallOverlapsElevationRange(edge.object, bottom, bottom + height);
			});
		},
		'MIXED',
	);
	libWrapper.register(
		MODULE_ID,
		'foundry.canvas.perception.DetectionMode.prototype._testLOS',
		function (wrapped, visionSource, mode, target, test) {
			return profile('DetectionMode._testLOS', () => {
				const coreVisible = wrapped(visionSource, mode, target, test);
				const cacheKey = target?.document ? getMovementVisibilityKey(this, visionSource, target) : null;
				if (cacheKey && isTokenMovementInProgress()) {
					const cached = movementVisibilityCache.get(cacheKey);
					if (cached) {
						if (cached.detectionFilter) target.detectionFilter = cached.detectionFilter;
						return cached.visible;
					}
				}
				let visible = coreVisible;
				if (this.walls && target?.document && this.type === this.constructor.DETECTION_TYPES.SIGHT && this._testAngle(visionSource, mode, target, test) && (coreVisible || !resolveIsHidden(target))) {
					visible = getCachedHeightVisibility(visionSource, target);
					const detectionFilter = visible && !coreVisible ? getHeightDetectionFilter('sight') : null;
					if (detectionFilter) target.detectionFilter = detectionFilter;
				}
				if (cacheKey) movementVisibilityCache.set(cacheKey, { visible, detectionFilter: visible ? target.detectionFilter : null });
				return visible;
			});
		},
		'MIXED',
	);
	libWrapper.register(
		MODULE_ID,
		'foundry.canvas.perception.DetectionModeLightPerception.prototype._testPoint',
		function (wrapped, visionSource, mode, target, test) {
			const visible = wrapped(visionSource, mode, target, test);
			if (visible || !target?.document) return visible;
			if (!this._testRange(visionSource, mode, target, test) || !this._testAngle(visionSource, mode, target, test)) return false;
			const heightVisible = getCachedHeightVisibility(visionSource, target) && isHeightAwareIlluminated(target);
			if (heightVisible) target.detectionFilter = getHeightDetectionFilter('light');
			return heightVisible;
		},
		'MIXED',
	);
}
