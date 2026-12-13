package main

// Карты без SVG (Лаборатория, Лабиринт, Ледокол) tarkov.dev показывает тайлами. seed склеивает
// тайлы одного масштаба в картинку на каждый слой и пишет SVG: слой — группа с картинкой, а
// viewBox — область Bounds карты. Окно показывает такую карту как любую SVG-карту.

import (
	"bytes"
	"encoding/base64"
	"errors"
	"fmt"
	"html"
	"image"
	"image/draw"
	"image/jpeg"
	"image/png"
	"io"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"

	"github.com/Vadimushka/tarkov-map/internal/data"
	"github.com/Vadimushka/tarkov-map/internal/mapgeo"
)

const (
	assetsMaps  = "https://assets.tarkov.dev/maps"
	tilePx      = 256  // сторона тайла tarkov.dev в точках, какой бы ни была в координатах карты
	tileMaxSide = 4096 // сторона склейки в точках: подробнее — тяжелее exe
	tileQuality = 80   // JPEG
	tileWorkers = 8
)

// grid — тайлы масштаба Zoom, покрывающие Bounds карты: столбцы X0…X0+NX-1, строки
// Y0…Y0+NY-1. View — область Bounds в координатах склейки, где тайл — TileSize единиц.
type grid struct {
	Zoom, X0, Y0, NX, NY int
	View                 [4]float64
}

// tileGrid повторяет Leaflet: точка карты на масштабе z — mapgeo.Project × 2^z, тайл (x, y)
// закрывает [x·TileSize, (x+1)·TileSize) по каждой оси.
func tileGrid(def mapgeo.MapDef, zoom int) grid {
	r := mapgeo.ImageRect(def)
	s, ts := math.Exp2(float64(zoom)), float64(def.TileSize)
	x0, y0 := int(math.Floor(r.X*s/ts)), int(math.Floor(r.Y*s/ts))
	x1, y1 := int(math.Ceil((r.X+r.W)*s/ts)), int(math.Ceil((r.Y+r.H)*s/ts))
	return grid{
		Zoom: zoom, X0: x0, Y0: y0, NX: x1 - x0, NY: y1 - y0,
		View: [4]float64{r.X*s - float64(x0)*ts, r.Y*s - float64(y0)*ts, r.W * s, r.H * s},
	}
}

// tileZoom — самый подробный масштаб, при котором склейка не больше maxSide точек по стороне,
// но не мельче MinZoom.
func tileZoom(def mapgeo.MapDef, maxSide int) int {
	for z := def.MaxZoom; z > def.MinZoom; z-- {
		if g := tileGrid(def, z); max(g.NX, g.NY)*tilePx <= maxSide {
			return z
		}
	}
	return def.MinZoom
}

// tileMap склеивает SVG карты из тайлов: базовый слой и этажи со своими тайлами. Слой, у
// которого не нашлось ни одного тайла, — ошибка: карта в списке была бы пустой.
func (d *downloader) tileMap(dir string, def mapgeo.MapDef) error {
	g := tileGrid(def, tileZoom(def, d.tileMaxSide))
	layers := []mapgeo.Layer{{Name: "base", SVGLayer: def.SVGLayer, TilePath: def.TilePath}}
	for _, l := range def.Layers {
		if l.TilePath != "" {
			layers = append(layers, l)
		}
	}
	w, h := g.NX*def.TileSize, g.NY*def.TileSize
	var b strings.Builder
	fmt.Fprintf(&b, `<svg xmlns="http://www.w3.org/2000/svg" viewBox="%s">`+"\n", floats(g.View[:]))
	for i, l := range layers {
		img, err := d.stitch(l.TilePath, g)
		if err != nil {
			return fmt.Errorf("тайлы %s, слой %s: %w", def.Key, l.Name, err)
		}
		jpg, mask, err := encodeLayer(img)
		if err != nil {
			return fmt.Errorf("тайлы %s, слой %s: %w", def.Key, l.Name, err)
		}
		maskAttr := ""
		if mask != nil {
			id := "tm-mask-" + strconv.Itoa(i)
			maskAttr = ` mask="url(#` + id + `)"`
			fmt.Fprintf(&b, `<mask id="%s" maskUnits="userSpaceOnUse" x="0" y="0" width="%d" height="%d" color-interpolation="sRGB">`+
				`<image width="%d" height="%d" preserveAspectRatio="none" href="data:image/png;base64,%s"/></mask>`+"\n",
				id, w, h, w, h, base64.StdEncoding.EncodeToString(mask))
		}
		fmt.Fprintf(&b, `<g id="%s"><image width="%d" height="%d" preserveAspectRatio="none" href="data:image/jpeg;base64,%s"%s/></g>`+"\n",
			html.EscapeString(l.SVGLayer), w, h, base64.StdEncoding.EncodeToString(jpg), maskAttr)
	}
	b.WriteString("</svg>\n")
	dst := filepath.Join(dir, filepath.FromSlash(data.SVGName(def)))
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	return os.WriteFile(dst, []byte(b.String()), 0o644)
}

// stitch скачивает тайлы сетки и кладёт их на одну картинку; тайла нет (404, за краем
// карты) — место остаётся прозрачным.
func (d *downloader) stitch(tilePath string, g grid) (*image.RGBA, error) {
	if d.assetsBase != "" {
		tilePath = strings.Replace(tilePath, assetsMaps, d.assetsBase, 1)
	}
	canvas := image.NewRGBA(image.Rect(0, 0, g.NX*tilePx, g.NY*tilePx))
	jobs := make(chan image.Point)
	var (
		mu       sync.Mutex
		firstErr error
		found    int
		wg       sync.WaitGroup
	)
	for range tileWorkers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for p := range jobs {
				url := strings.NewReplacer("{z}", strconv.Itoa(g.Zoom), "{x}", strconv.Itoa(g.X0+p.X), "{y}", strconv.Itoa(g.Y0+p.Y)).Replace(tilePath)
				tile, err := d.tile(url)
				mu.Lock()
				if err != nil && firstErr == nil {
					firstErr = err
				}
				if tile != nil {
					found++
				}
				mu.Unlock()
				if tile != nil { // тайлы не пересекаются: пишут в разные точки картинки
					at := image.Pt(p.X*tilePx, p.Y*tilePx)
					draw.Draw(canvas, image.Rectangle{at, at.Add(image.Pt(tilePx, tilePx))}, tile, tile.Bounds().Min, draw.Src)
				}
			}
		}()
	}
	for y := range g.NY {
		for x := range g.NX {
			jobs <- image.Pt(x, y)
		}
	}
	close(jobs)
	wg.Wait()
	if firstErr != nil {
		return nil, firstErr
	}
	if found == 0 {
		return nil, errors.New("ни одного тайла")
	}
	return canvas, nil
}

// tile — тайл по адресу; nil без ошибки — тайла нет (404).
func (d *downloader) tile(url string) (image.Image, error) {
	resp, err := d.client.Get(url)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return nil, nil
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("%s: HTTP %d", url, resp.StatusCode)
	}
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	img, err := png.Decode(bytes.NewReader(b))
	if err != nil {
		return nil, fmt.Errorf("%s: %w", url, err)
	}
	if s := img.Bounds().Size(); s != image.Pt(tilePx, tilePx) {
		return nil, fmt.Errorf("%s: тайл %d×%d, ждали %d×%d", url, s.X, s.Y, tilePx, tilePx)
	}
	return img, nil
}

// encodeLayer — цвет в JPEG (прозрачное — чёрным) и, если слой где-то прозрачен, маска в PNG:
// белое — видно, чёрное — нет. PNG с прозрачностью для таких картинок в разы тяжелее.
func encodeLayer(img *image.RGBA) (jpg, mask []byte, err error) {
	var cb bytes.Buffer
	if err := jpeg.Encode(&cb, img, &jpeg.Options{Quality: tileQuality}); err != nil {
		return nil, nil, err
	}
	gray := image.NewGray(img.Bounds())
	opaque := true
	for i := range gray.Pix {
		a := img.Pix[4*i+3]
		gray.Pix[i] = a
		opaque = opaque && a == 255
	}
	if opaque {
		return cb.Bytes(), nil, nil
	}
	var mb bytes.Buffer
	if err := (&png.Encoder{CompressionLevel: png.BestCompression}).Encode(&mb, gray); err != nil {
		return nil, nil, err
	}
	return cb.Bytes(), mb.Bytes(), nil
}

func floats(f []float64) string {
	parts := make([]string, len(f))
	for i, v := range f {
		parts[i] = strconv.FormatFloat(v, 'g', -1, 64)
	}
	return strings.Join(parts, " ")
}
