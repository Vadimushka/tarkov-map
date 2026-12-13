package main

import (
	"archive/zip"
	"bytes"
	"encoding/base64"
	"encoding/xml"
	"image"
	"image/color"
	"image/draw"
	"image/jpeg"
	"image/png"
	"net/http"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/Vadimushka/tarkov-map/internal/data"
	"github.com/Vadimushka/tarkov-map/internal/mapgeo"
)

// Карта (x, z) → (x+10, -z+20); Bounds на ней — прямоугольник 10…310 × 20…120. На масштабе 1
// это 20…620 × 40…240, тайлы по 128: столбцы 0…4, строки 0…1.
var testDef = mapgeo.MapDef{Transform: []float64{1, 10, 1, 20}, Bounds: [2][2]float64{{0, 0}, {300, -100}}, TileSize: 128, MinZoom: 0, MaxZoom: 6}

func TestTileGrid(t *testing.T) {
	g := tileGrid(testDef, 1)
	want := grid{Zoom: 1, X0: 0, Y0: 0, NX: 5, NY: 2, View: [4]float64{20, 40, 600, 200}}
	if g != want {
		t.Errorf("tileGrid = %+v, want %+v", g, want)
	}
	// Bounds кончается ровно на границе тайла — лишнего пустого столбца нет
	d := testDef
	d.Bounds = [2][2]float64{{-10, 0}, {118, -100}} // 0…128 по x на масштабе 0
	if g := tileGrid(d, 0); g.X0 != 0 || g.NX != 1 {
		t.Errorf("тайлы по x: с %d, %d шт.", g.X0, g.NX)
	}
}

// Масштаб — самый подробный, при котором склейка влезает в maxSide точек по стороне (тайл
// 256 точек), но не мельче MinZoom.
func TestTileZoom(t *testing.T) {
	for maxSide, want := range map[int]int{1024: 0, 2048: 1, 100000: 6} {
		if got := tileZoom(testDef, maxSide); got != want {
			t.Errorf("tileZoom(%d) = %d, want %d", maxSide, got, want)
		}
	}
	d := testDef
	d.MinZoom = 2
	if got := tileZoom(d, 1024); got != 2 {
		t.Errorf("мельче MinZoom: %d", got)
	}
}

// serveTile отдаёт тайлы tarkov.dev для Лаборатории из testdata: первый уровень — сплошной
// (без маски), второй — прозрачный с квадратом, технический — через один (остальных нет,
// как за краем карты).
func serveTile(w http.ResponseWriter, r *http.Request) {
	parts := strings.Split(strings.TrimSuffix(r.URL.Path, ".png"), "/")
	x, _ := strconv.Atoi(parts[len(parts)-2])
	y, _ := strconv.Atoi(parts[len(parts)-1])
	layer := parts[len(parts)-4]
	img := image.NewNRGBA(image.Rect(0, 0, tilePx, tilePx))
	switch layer {
	case "1st":
		draw.Draw(img, img.Bounds(), image.NewUniform(color.NRGBA{200, 200, 200, 255}), image.Point{}, draw.Src)
	case "2nd":
		for py := 0; py < 16; py++ {
			for px := 0; px < 16; px++ {
				img.SetNRGBA(px, py, color.NRGBA{255, 0, 0, 255})
			}
		}
	case "technical":
		if (x+y)%2 != 0 {
			http.NotFound(w, r)
			return
		}
		img.SetNRGBA(0, 0, color.NRGBA{0, 0, 255, 255})
	default:
		http.NotFound(w, r)
		return
	}
	png.Encode(w, img)
}

// tileSVG — разобранная склеенная SVG: viewBox, группы по id и картинки по ссылке маски.
type tileSVG struct {
	ViewBox string `xml:"viewBox,attr"`
	Masks   []struct {
		ID    string `xml:"id,attr"`
		Image struct {
			Href string `xml:"href,attr"`
		} `xml:"image"`
	} `xml:"mask"`
	Groups []struct {
		ID    string `xml:"id,attr"`
		Image struct {
			Width  string `xml:"width,attr"`
			Height string `xml:"height,attr"`
			Href   string `xml:"href,attr"`
			Mask   string `xml:"mask,attr"`
		} `xml:"image"`
	} `xml:"g"`
}

func decodeDataURI(t *testing.T, uri, mime string) image.Image {
	t.Helper()
	prefix := "data:" + mime + ";base64,"
	if !strings.HasPrefix(uri, prefix) {
		t.Fatalf("ссылка %.40q, ждали %s", uri, prefix)
	}
	b, err := base64.StdEncoding.DecodeString(uri[len(prefix):])
	if err != nil {
		t.Fatal(err)
	}
	var img image.Image
	if mime == "image/jpeg" {
		img, err = jpeg.Decode(bytes.NewReader(b))
	} else {
		img, err = png.Decode(bytes.NewReader(b))
	}
	if err != nil {
		t.Fatal(err)
	}
	return img
}

// Лаборатория в снимке — SVG из тайлов: viewBox — область Bounds, слои — группы с id этажей,
// у прозрачных слоёв — маска. Окно показывает её как любую SVG-карту.
func TestRunBuildsTileMap(t *testing.T) {
	out := filepath.Join(t.TempDir(), "data.zip")
	if err := run(out, fakeTarkovDev(t, nil)); err != nil {
		t.Fatal(err)
	}
	zr, err := zip.OpenReader(out)
	if err != nil {
		t.Fatal(err)
	}
	defer zr.Close()
	s := data.NewStore(zr)
	if err := s.Load("pve"); err != nil {
		t.Fatal(err)
	}
	def, ok := s.MapDef("the-lab")
	if !ok {
		t.Fatal("нет карты Лаборатории")
	}
	text, err := s.SVG(def)
	if err != nil {
		t.Fatal(err)
	}
	var doc tileSVG
	if err := xml.Unmarshal([]byte(text), &doc); err != nil {
		t.Fatal(err)
	}
	g := tileGrid(def, tileZoom(def, testTileMaxSide))
	if want := fmtFloats(g.View[:]); doc.ViewBox != want {
		t.Errorf("viewBox = %q, want %q", doc.ViewBox, want)
	}
	var ids []string
	for _, gr := range doc.Groups {
		ids = append(ids, gr.ID)
	}
	if strings.Join(ids, "|") != "tile:base|tile:Second Level|tile:Technical" {
		t.Fatalf("группы = %q", ids)
	}
	masks := map[string]string{}
	for _, m := range doc.Masks {
		masks["url(#"+m.ID+")"] = m.Image.Href
	}
	for _, gr := range doc.Groups {
		img := decodeDataURI(t, gr.Image.Href, "image/jpeg")
		if b := img.Bounds(); b.Dx() != g.NX*tilePx || b.Dy() != g.NY*tilePx {
			t.Errorf("%s: картинка %v, ждали %d×%d тайлов", gr.ID, b, g.NX, g.NY)
		}
		if gr.Image.Width != strconv.Itoa(g.NX*def.TileSize) || gr.Image.Height != strconv.Itoa(g.NY*def.TileSize) {
			t.Errorf("%s: размер в SVG %s×%s", gr.ID, gr.Image.Width, gr.Image.Height)
		}
		if gr.ID == "tile:base" {
			if gr.Image.Mask != "" {
				t.Errorf("у сплошного слоя маска %q", gr.Image.Mask)
			}
			continue
		}
		mask, ok := masks[gr.Image.Mask]
		if !ok {
			t.Errorf("%s: нет маски %q", gr.ID, gr.Image.Mask)
			continue
		}
		m := decodeDataURI(t, mask, "image/png")
		if gr.ID == "tile:Second Level" {
			// квадрат 16×16 в углу тайла непрозрачен, остальное прозрачно
			if r, _, _, _ := m.At(0, 0).RGBA(); r != 0xffff {
				t.Errorf("маска второго уровня в квадрате: %v", m.At(0, 0))
			}
			if r, _, _, _ := m.At(100, 100).RGBA(); r != 0 {
				t.Errorf("маска второго уровня вне квадрата: %v", m.At(100, 100))
			}
		}
	}
}

func fmtFloats(f []float64) string {
	parts := make([]string, len(f))
	for i, v := range f {
		parts[i] = strconv.FormatFloat(v, 'g', -1, 64)
	}
	return strings.Join(parts, " ")
}
