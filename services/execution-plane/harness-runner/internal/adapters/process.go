package adapters

import (
	"bufio"
	"bytes"
	"context"
	"io"
	"os/exec"
	"strings"
	"sync"
)

// SpawnOptions for a vendor CLI process.
type SpawnOptions struct {
	Cwd   string
	Env   map[string]string
	Stdin string
}

// ExitStatus of a process.
type ExitStatus struct {
	ExitCode int
	Signal   string
}

// Process is a running vendor CLI. Lines yields stdout split into lines and is closed at EOF.
type Process interface {
	Lines() <-chan string
	Stderr() string
	Wait() ExitStatus
	Kill()
}

// Spawner starts processes (in production: inside the sandbox; tests: FakeSpawner).
type Spawner interface {
	Spawn(ctx context.Context, cmd string, args []string, opts SpawnOptions) (Process, error)
}

// LineSplitter splits a byte stream into lines tolerant to arbitrary chunk boundaries (strips trailing \r).
type LineSplitter struct{ buf []byte }

// Push adds a chunk and returns complete lines.
func (s *LineSplitter) Push(chunk []byte) []string {
	s.buf = append(s.buf, chunk...)
	var out []string
	for {
		i := bytes.IndexByte(s.buf, '\n')
		if i < 0 {
			return out
		}
		out = append(out, strings.TrimSuffix(string(s.buf[:i]), "\r"))
		s.buf = s.buf[i+1:]
	}
}

// End flushes a trailing partial line.
func (s *LineSplitter) End() []string {
	if len(s.buf) == 0 {
		return nil
	}
	l := strings.TrimSuffix(string(s.buf), "\r")
	s.buf = nil
	return []string{l}
}

// LineWriter is an io.Writer that emits complete lines on a channel (used by streaming sandbox exec).
type LineWriter struct {
	mu  sync.Mutex
	sp  LineSplitter
	out chan<- string
	ctx context.Context
}

// NewLineWriter creates a LineWriter.
func NewLineWriter(ctx context.Context, out chan<- string) *LineWriter {
	return &LineWriter{out: out, ctx: ctx}
}

func (w *LineWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	for _, l := range w.sp.Push(p) {
		select {
		case w.out <- l:
		case <-w.ctx.Done():
			return 0, w.ctx.Err()
		}
	}
	return len(p), nil
}

// Flush emits the trailing partial line.
func (w *LineWriter) Flush() {
	w.mu.Lock()
	defer w.mu.Unlock()
	for _, l := range w.sp.End() {
		select {
		case w.out <- l:
		case <-w.ctx.Done():
		}
	}
}

// ---------------------------------------------------------------- local exec spawner (dev / conformance -live only)

// ExecSpawner runs processes on the host with os/exec (no shell). NOT isolated: only used by the conformance
// bench in -live mode on developer machines; the harness runner always spawns inside the sandbox.
type ExecSpawner struct{}

type execProc struct {
	cmd    *exec.Cmd
	lines  chan string
	stderr bytes.Buffer
	mu     sync.Mutex
	done   chan ExitStatus
	exit   *ExitStatus
}

func (ExecSpawner) Spawn(ctx context.Context, cmd string, args []string, o SpawnOptions) (Process, error) {
	c := exec.CommandContext(ctx, cmd, args...)
	c.Dir = o.Cwd
	if o.Env != nil {
		for k, v := range o.Env {
			c.Env = append(c.Env, k+"="+v)
		}
	}
	p := &execProc{cmd: c, lines: make(chan string, 64), done: make(chan ExitStatus, 1)}
	c.Stderr = &lockedWriter{w: &p.stderr, mu: &p.mu}
	if o.Stdin != "" {
		c.Stdin = strings.NewReader(o.Stdin)
	}
	out, err := c.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err := c.Start(); err != nil {
		return nil, err
	}
	go func() {
		r := bufio.NewReaderSize(out, 1<<20)
		var sp LineSplitter
		buf := make([]byte, 64<<10)
		for {
			n, err := r.Read(buf)
			for _, l := range sp.Push(buf[:n]) {
				p.lines <- l
			}
			if err != nil {
				if err != io.EOF {
					p.mu.Lock()
					p.stderr.WriteString(err.Error())
					p.mu.Unlock()
				}
				break
			}
		}
		for _, l := range sp.End() {
			p.lines <- l
		}
		close(p.lines)
		st := ExitStatus{}
		if err := c.Wait(); err != nil {
			if ee, ok := err.(*exec.ExitError); ok {
				st.ExitCode = ee.ExitCode()
			} else {
				st.ExitCode = 127
			}
		}
		p.done <- st
	}()
	return p, nil
}

func (p *execProc) Lines() <-chan string { return p.lines }
func (p *execProc) Stderr() string       { p.mu.Lock(); defer p.mu.Unlock(); return p.stderr.String() }
func (p *execProc) Wait() ExitStatus {
	if p.exit == nil {
		st := <-p.done
		p.exit = &st
	}
	return *p.exit
}
func (p *execProc) Kill() {
	if p.cmd.Process != nil {
		_ = p.cmd.Process.Kill()
	}
}

type lockedWriter struct {
	w  io.Writer
	mu *sync.Mutex
}

func (l *lockedWriter) Write(b []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.w.Write(b)
}

// ---------------------------------------------------------------- fake spawner (tests, offline bench)

// FakeScript is a scripted process output.
type FakeScript struct {
	Stdout   []string // raw chunks (may cut lines anywhere)
	Lines    []string // whole lines (each gets "\n")
	Stderr   string
	ExitCode int
}

// FakeInvocation records a Spawn call.
type FakeInvocation struct {
	Cmd    string
	Args   []string
	Opts   SpawnOptions
	Killed bool
}

// FakeSpawner replays scripts in order (the last one repeats).
type FakeSpawner struct {
	mu          sync.Mutex
	Scripts     []func(inv *FakeInvocation) FakeScript
	Invocations []*FakeInvocation
	i           int
}

// NewFakeSpawner builds a FakeSpawner from static scripts.
func NewFakeSpawner(scripts ...FakeScript) *FakeSpawner {
	f := &FakeSpawner{}
	for _, s := range scripts {
		s := s
		f.Scripts = append(f.Scripts, func(*FakeInvocation) FakeScript { return s })
	}
	return f
}

// Count returns the number of spawns.
func (f *FakeSpawner) Count() int { f.mu.Lock(); defer f.mu.Unlock(); return len(f.Invocations) }

func (f *FakeSpawner) Spawn(ctx context.Context, cmd string, args []string, o SpawnOptions) (Process, error) {
	f.mu.Lock()
	inv := &FakeInvocation{Cmd: cmd, Args: append([]string(nil), args...), Opts: o}
	f.Invocations = append(f.Invocations, inv)
	var s FakeScript
	if len(f.Scripts) > 0 {
		idx := f.i
		if idx >= len(f.Scripts) {
			idx = len(f.Scripts) - 1
		}
		s = f.Scripts[idx](inv)
	}
	f.i++
	f.mu.Unlock()
	chunks := s.Stdout
	if chunks == nil {
		for _, l := range s.Lines {
			chunks = append(chunks, l+"\n")
		}
	}
	p := &fakeProc{inv: inv, lines: make(chan string), script: s, done: make(chan struct{})}
	go func() {
		defer close(p.done)
		defer close(p.lines)
		var sp LineSplitter
		for _, c := range chunks {
			for _, l := range sp.Push([]byte(c)) {
				select {
				case p.lines <- l:
				case <-ctx.Done():
					return
				case <-p.kill():
					return
				}
			}
		}
		for _, l := range sp.End() {
			select {
			case p.lines <- l:
			case <-ctx.Done():
			case <-p.kill():
			}
		}
	}()
	return p, nil
}

type fakeProc struct {
	inv    *FakeInvocation
	lines  chan string
	script FakeScript
	done   chan struct{}
	mu     sync.Mutex
	killCh chan struct{}
}

func (p *fakeProc) kill() chan struct{} {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.killCh == nil {
		p.killCh = make(chan struct{})
	}
	return p.killCh
}
func (p *fakeProc) Lines() <-chan string { return p.lines }
func (p *fakeProc) Stderr() string       { return p.script.Stderr }
func (p *fakeProc) Wait() ExitStatus {
	<-p.done
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.inv.Killed {
		return ExitStatus{ExitCode: 143, Signal: "SIGTERM"}
	}
	return ExitStatus{ExitCode: p.script.ExitCode}
}
func (p *fakeProc) Kill() {
	ch := p.kill()
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.inv.Killed {
		p.inv.Killed = true
		close(ch)
	}
}
