package api

import (
	"net/http"

	"example.com/svc/internal/db"
	"github.com/gin-gonic/gin"
)

type Server struct{ db *db.DB }

func (s *Server) Routes(mux *http.ServeMux) {
	mux.HandleFunc("/healthz", s.health)
	mux.HandleFunc("POST /items/{id}", s.create)
	r := gin.Default()
	v1 := r.Group("/v1")
	v1.GET("/users/:id", getUser)
	_ = "r.GET(\"/fake\", nope)"
}

func (s *Server) health(w http.ResponseWriter, r *http.Request) {}
func (s *Server) create(w http.ResponseWriter, r *http.Request) {}
func getUser(c *gin.Context)                                     {}
